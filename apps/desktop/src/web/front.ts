// The one door of a Deployer server. In this order: the name it was asked for, the networks it opens
// to, sign-in, and only then the calls. Everything but the pages of the sign-in needs a session of
// someone who may deploy.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonObjectBody, sendJson } from "@draftmesh/daemon/oss/json-body";
import { hostAllowed, originAllowedForPost } from "@draftmesh/daemon/oss/request-gates";
import type { AuthenticatedMember, AuthProvider } from "@draftmesh/server/auth/provider";
import { isProxyPeerRange, normalizeAddress } from "@draftmesh/server/auth/client-rate-limit";
import { fileAt, readAsset } from "../main/assets";
import { CALL_NAMES, dispatch, type CallName, type Calls } from "../main/ipc";
import type { DeploymentView, Result } from "../shared/contract";
import { networkCheck } from "../shared/networks";
import { GRANTS, type AdminCall, type CallReply, type Grant, type ServerEvent } from "../shared/server-contract";
import type { ActivityLog } from "./activity";
import { mayDeploy, meOf, type People } from "./people";
import type { Uploads } from "./uploads";

/** A key file of 64 KB, written as JSON, fits. */
const BODY_LIMIT = 512 * 1024;
const HEARTBEAT_MS = 25_000;
const LINK_MS = 60_000;

/** These happen in the browser, or not at all. */
const NOT_HERE: ReadonlySet<CallName> = new Set(["copyText", "openLink", "pickFile", "revealFolder"]);
/** These only look. The rest goes to the activity log. */
const LOOKS: ReadonlySet<string> = new Set([
  "appInfo", "list", "source", "checkSource", "awsProfiles", "options", "detectDns", "dnsZones", "savedKeys", "openSite", "me", "people", "activity",
]);

const HEADERS = {
  "x-content-type-options": "nosniff",
  // Not "no-referrer": with that, browsers post the sign-out form with "Origin: null", which is refused.
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};
const PAGE_HEADERS = {
  ...HEADERS,
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    // Signing out can lead on to the identity provider.
    "base-uri 'none'; form-action 'self' https:; frame-ancestors 'none'",
};

export interface FrontOptions {
  calls: Calls;
  provider: AuthProvider;
  people: People;
  uploads: Uploads;
  activity: ActivityLog;
  assetsDir: string;
  publicOrigin(): string;
  allowedNetworks: string[];
  trustedProxy: boolean;
  /** Runs a call and collects the address it wants opened. */
  opening<T>(work: () => Promise<T>): Promise<{ value: T; url: string | null }>;
  log(line: string): void;
  now(): number;
}

export interface Front {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  changed(view: DeploymentView): void;
  removed(id: string): void;
  /** Ends the live connections of a session, or of everyone with that member id. */
  drop(who: { sessionId: string } | { memberId: string }): void;
  close(): void;
}

/**
 * Whose address a request comes from. Behind a proxy it is the last entry of X-Forwarded-For, the one
 * the proxy wrote itself; anything before it may be the visitor's invention. null when nobody can say.
 */
export function clientAddress(req: Pick<IncomingMessage, "socket" | "headers">, trustedProxy: boolean): string | null {
  const peer = normalizeAddress(req.socket.remoteAddress);
  if (!trustedProxy || peer === null || !isProxyPeerRange(peer)) return peer;
  return normalizeAddress([req.headers["x-forwarded-for"] ?? ""].flat().join(",").split(",").at(-1));
}

export function createFront(opts: FrontOptions): Front {
  const { calls, provider, people, uploads, activity, log, now } = opts;
  const inNetwork = opts.allowedNetworks.length > 0 ? networkCheck(opts.allowedNetworks) : () => true;
  const listeners = new Set<{ res: ServerResponse; who: AuthenticatedMember; timer: NodeJS.Timeout }>();
  const links = new Map<string, { url: string; memberId: string; until: number }>();
  /** What the activity log calls a deployment. */
  const names = new Map<string, string>();

  function plain(res: ServerResponse, status: number, text: string): void {
    res.writeHead(status, { ...HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(text);
  }

  function redirect(res: ServerResponse, location: string): void {
    res.writeHead(302, { ...HEADERS, location, "cache-control": "no-store" });
    res.end();
  }

  /** A signed-in person who may deploy; otherwise the answer is sent. */
  async function deployer(req: IncomingMessage, res: ServerResponse): Promise<AuthenticatedMember | null> {
    const who = await provider.authenticate(req);
    if (who && mayDeploy(who.member)) return who;
    req.resume();
    sendJson(req, res, who ? 403 : 401, { error: who ? "no_access" : "signed_out" });
    return null;
  }

  async function record(who: AuthenticatedMember, action: string, about: string | null, work: () => Promise<unknown>): Promise<unknown> {
    let ok = false;
    try {
      const value = await work();
      ok = (value as Partial<Result<unknown>> | null)?.ok !== false;
      return value;
    } finally {
      if (!LOOKS.has(action)) activity.add({ who: who.member.email ?? who.member.displayName, action, about, ok });
    }
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const [kind, name = "", ...rest] = path.split("/");
    if (!name || rest.length > 0 || !["call", "admin"].includes(kind!)) {
      req.resume();
      return sendJson(req, res, 404, { error: "not_found" });
    }
    // Everyone signed in may ask who they are, to be told that they have to wait.
    const who = kind === "admin" && name === "me" ? await provider.authenticate(req) : await deployer(req, res);
    if (!who) {
      req.resume();
      if (!res.headersSent) sendJson(req, res, 401, { error: "signed_out" });
      return;
    }
    const body = await readJsonObjectBody(req, BODY_LIMIT);
    if (!body.ok || !Array.isArray(body.value.args)) return sendJson(req, res, body.ok ? 400 : body.status, { error: "bad_request" });
    const { args } = body.value as { args: unknown[] };
    const reply = kind === "call" ? await call(who, name, args) : await adminCall(who, name, args);
    if (reply === null) return sendJson(req, res, 404, { error: "not_found" });
    sendJson(req, res, 200, reply);
  }

  async function call(who: AuthenticatedMember, name: string, args: unknown[]): Promise<CallReply | null> {
    if (name === "pickFile") {
      const [file, content] = args;
      if (typeof file !== "string" || typeof content !== "string") throw new Error("Invalid file");
      return { value: uploads.add(file.slice(0, 200), content) };
    }
    if (!(CALL_NAMES as string[]).includes(name) || NOT_HERE.has(name as CallName)) return null;
    // JSON has no undefined: an argument that was left out arrives as null.
    const given = args.map((arg) => arg ?? undefined);
    const id = typeof given[0] === "string" ? given[0] : "";
    const about = names.get(id) ?? (name === "removeProduct" ? id : name === "saveSource" || name === "addProduct" ? (given[0] as { repository?: unknown } | undefined)?.repository : null);
    const { value, url } = await opts.opening(() =>
      record(who, name, typeof about === "string" ? about.slice(0, 200) : null, () => dispatch(calls, name as CallName, given)));
    if (url === null) return { value };
    for (const [key, link] of links) if (link.until <= now()) links.delete(key);
    const key = randomUUID();
    links.set(key, { url, memberId: who.member.id, until: now() + LINK_MS });
    return { value, open: `/open/${key}` };
  }

  async function adminCall(who: AuthenticatedMember, name: string, [first, second]: unknown[]): Promise<CallReply | null> {
    if (name === "me") return { value: meOf(who.member) };
    if (name === "activity") return { value: activity.latest() };
    const run = async (about: string | null, work: () => Promise<unknown>): Promise<CallReply> => ({
      value: who.member.role === "owner" ? await record(who, name, about, work)
        : { ok: false, error: { title: "Only an owner can do this.", hint: "Ask an owner of this Deployer." } },
    });
    if (first !== undefined && (typeof first !== "string" || first.length > 300)) throw new Error("Invalid request");
    const id = first ?? "";
    const known = async (): Promise<string> => {
      const { people: all, invites } = await people.view();
      const person = all.find((p) => p.id === id);
      return person ? person.email ?? person.name : invites.find((i) => i.id === id)?.email ?? id;
    };
    switch (name as AdminCall) {
      case "people": return run(null, () => people.view());
      case "invite": return run(id, () => people.invite(id, who.member.id));
      case "cancelInvite": return run(await known(), () => people.cancelInvite(id));
      case "setAccess":
        if (!GRANTS.includes(second as Grant)) throw new Error("Invalid request");
        return run(`${await known()}: ${second as Grant}`, async () => {
          const result = await people.setAccess(id, second as Grant);
          // Their open pages connect again, and are asked who they are.
          if (result.ok) for (const { res, who } of listeners) if (who.member.id === id) res.end();
          return result;
        });
      default: return null;
    }
  }

  const write = (res: ServerResponse, event: ServerEvent): void => void res.write(`data: ${JSON.stringify(event)}\n\n`);

  async function events(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const who = await deployer(req, res);
    if (!who) return;
    res.writeHead(200, { ...HEADERS, "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
    const timer = setInterval(() => {
      // Sessions run out, and access is taken away.
      void provider.authenticate(req).then((still) => (still && mayDeploy(still.member) ? res.write(": here\n\n") : res.end()));
    }, HEARTBEAT_MS);
    const listener = { res, who, timer };
    res.on("close", () => {
      clearInterval(timer);
      listeners.delete(listener);
    });
    // Listed and added without a pause in between, so that no change is missed.
    const views = await calls.list();
    if (res.closed) return clearInterval(timer);
    listeners.add(listener);
    write(res, { type: "snapshot", views });
  }

  const broadcast = (event: ServerEvent): void => {
    for (const { res } of listeners) write(res, event);
  };

  async function open(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    const link = links.get(key);
    const who = await provider.authenticate(req);
    if (!link || link.until <= now() || !who || !mayDeploy(who.member) || who.member.id !== link.memberId) {
      return plain(res, 404, "This link has been used already. Go back to the Deployer and open it again.");
    }
    links.delete(key);
    redirect(res, link.url);
  }

  async function page(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (pathname === "/" && !(await provider.authenticate(req))) {
      const signIn = await provider.signInRedirect(req);
      if (signIn) return redirect(res, signIn);
    }
    const path = fileAt(pathname);
    const asset = path && await readAsset(opts.assetsDir, path);
    if (!asset) return plain(res, 404, "Not found");
    res.writeHead(200, { ...PAGE_HEADERS, "content-type": asset.type, "cache-control": path.startsWith("fonts/") ? "public, max-age=31536000, immutable" : "no-cache" });
    res.end(req.method === "HEAD" ? undefined : asset.body);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = opts.publicOrigin();
    const method = req.method ?? "GET";
    const looks = method === "GET" || method === "HEAD";
    if (!hostAllowed(req.headers.host, origin)) {
      req.resume();
      return plain(res, 421, "Misdirected request");
    }
    const { pathname } = new URL(req.url ?? "/", "http://route.invalid");
    // Says nothing but that it runs, to the health check of the container and to the Deployer that set it up.
    if (looks && pathname === "/v1/health") return sendJson(req, res, 200, { ok: true });

    const address = clientAddress(req, opts.trustedProxy);
    if (opts.allowedNetworks.length > 0 && (address === null || !inNetwork(address))) {
      req.resume();
      return plain(res, 403, "This Deployer only opens from certain networks, and yours is not one of them. Connect to your organization's network, then try again.");
    }
    if (!looks && (method !== "POST" || !originAllowedForPost(req.headers.origin, origin))) {
      req.resume();
      return plain(res, 403, "Refused");
    }
    if (provider.ownsRoute(method, pathname)) return provider.handleRoute(req, res);
    if (!looks) {
      if (pathname.startsWith("/api/")) return api(req, res, pathname.slice(5));
      req.resume();
      return plain(res, 404, "Not found");
    }
    if (pathname === "/api/events") return events(req, res);
    if (pathname.startsWith("/open/")) return open(req, res, pathname.slice(6));
    return page(req, res, pathname);
  }

  return {
    async handle(req, res) {
      try {
        await route(req, res);
      } catch (error) {
        // Only the kind of error: its message can quote what somebody typed.
        log(`A request to ${(req.url ?? "").split("?")[0]!.replace(/^\/open\/.*/, "/open").slice(0, 100)} failed (${error instanceof Error ? error.name : "error"}).`);
        if (res.headersSent) return void res.destroy();
        sendJson(req, res, 500, { error: "failed" });
      }
    },
    changed(view) {
      names.set(view.id, view.settings.domain);
      broadcast({ type: "changed", view });
    },
    removed(id) {
      names.delete(id);
      broadcast({ type: "removed", id });
    },
    drop(who) {
      for (const { res, who: { session, member } } of listeners) {
        if ("sessionId" in who ? session.id === who.sessionId : member.id === who.memberId) res.end();
      }
    },
    close() {
      for (const { res } of listeners) res.end();
    },
  };
}
