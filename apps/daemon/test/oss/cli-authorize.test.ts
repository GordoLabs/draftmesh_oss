import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { ROLE_CAPABILITY } from "@draftmesh/engine/policy/types";
import { codeChallengeS256, generateCodeVerifier, generateState } from "@draftmesh/server/auth/pkce";

import { verifyBearer } from "../../src/oss/bearer-auth.js";
import {
  CLI_CODE_TTL_MS,
  CLI_REQUEST_TTL_MS,
  CLI_TOKEN_RATE_LIMIT,
  createCliAuthorize,
  sanitizeClientName,
  type CliAuthorizeHandle,
} from "../../src/oss/cli-authorize.js";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import type { CliTokenResponse, InstanceAdmin } from "../../src/oss/types.js";

const ORIGIN = "http://127.0.0.1:4400";
const DAY = 24 * 60 * 60 * 1000;
const PORT = 5555;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;

let meta: MetaStore;
let owner: MemberRecord;
let member: MemberRecord | null;
let clock: number;
let logs: string[];
let cli: CliAuthorizeHandle;
let server: http.Server;
let base: string;

function startServer(
  admin: Pick<InstanceAdmin, "mintPat">,
  extra: { trustedProxy?: boolean; rateLimitMaxKeys?: number } = {},
): Promise<void> {
  cli = createCliAuthorize({ meta, admin, publicOrigin: () => ORIGIN, log: (l) => logs.push(l), now: () => clock, ...extra });
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    // Mirrors the front: /cli/token never sees a member.
    void cli.handle(req, res, { member: pathname === "/cli/token" ? null : member });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

beforeEach(async () => {
  meta = await openSqliteMetaStore(":memory:");
  owner = await meta.members.create({
    email: "owner@example.com",
    displayName: "Owner <O'Brien> & co",
    role: "owner",
    passwordHash: "x",
  });
  member = owner;
  clock = Date.now();
  logs = [];
  await startServer(createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "builtin" }));
});

afterEach(async () => {
  cli.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await meta.close();
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function send(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string; chunked?: boolean } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined && !opts.chunked) headers["Content-Length"] = String(Buffer.byteLength(opts.body));
    const req = http.request(`${base}${path}`, { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function query(params: Record<string, string | string[] | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) sp.append(k, one);
  }
  return `/cli/authorize?${sp.toString()}`;
}

interface Flow {
  verifier: string;
  challenge: string;
  state: string;
}

function newFlow(): Flow {
  const verifier = generateCodeVerifier();
  return { verifier, challenge: codeChallengeS256(verifier), state: generateState() };
}

function validParams(flow: Flow, extra: Record<string, string | string[] | undefined> = {}) {
  return {
    redirect_uri: REDIRECT,
    state: flow.state,
    code_challenge: flow.challenge,
    code_challenge_method: "S256",
    ...extra,
  };
}

function requestIdFrom(html: string): string {
  const m = /name="request" value="([^"]+)"/.exec(html);
  if (!m?.[1]) throw new Error("no request id in page");
  return m[1];
}

async function openApproval(flow: Flow, extra: Record<string, string | string[] | undefined> = {}): Promise<{ reply: Reply; request: string }> {
  const reply = await send("GET", query(validParams(flow, extra)));
  expect(reply.status).toBe(200);
  return { reply, request: requestIdFrom(reply.body) };
}

function decide(request: string, decision: string): Promise<Reply> {
  return send("POST", "/cli/authorize", {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request, decision }).toString(),
  });
}

async function approveFlow(flow: Flow, extra: Record<string, string | string[] | undefined> = {}): Promise<string> {
  const { request } = await openApproval(flow, extra);
  const reply = await decide(request, "approve");
  expect(reply.status).toBe(303);
  const loc = new URL(reply.headers.location ?? "");
  const code = loc.searchParams.get("code");
  if (!code) throw new Error("no code");
  return code;
}

function exchange(body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return send("POST", "/cli/token", {
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("happy path", () => {
  it("approves, redirects a code to the loopback port and exchanges it for a working dm_pat_", async () => {
    const flow = newFlow();
    const { reply, request } = await openApproval(flow, { name: "<script>laptop</script>" });
    const csp = reply.headers["content-security-policy"] ?? "";
    expect(csp).toContain(`form-action 'self' http://127.0.0.1:${PORT}`);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(reply.headers["x-frame-options"]).toBe("DENY");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(reply.body).toContain("Approve the DraftMesh CLI");
    expect(reply.body).toContain("&quot;&lt;script&gt;laptop&lt;/script&gt;&quot; is asking to act as");
    expect(reply.body).not.toContain("<script>");
    expect(reply.body).toContain("Owner &lt;O&#39;Brien&gt; &amp; co (owner@example.com)");
    expect(reply.body).toContain("your role (owner) that lasts 90 days");
    expect(reply.body).toContain(`waiting on port ${PORT}`);
    expect(reply.body).toContain('<form method="post" action="/cli/authorize">');
    expect(reply.body).toContain('name="decision" value="approve"');
    expect(reply.body).toContain('name="decision" value="deny"');
    expect(request.length).toBeGreaterThan(20);

    const approved = await decide(request, "approve");
    expect(approved.status).toBe(303);
    const loc = approved.headers.location ?? "";
    expect(loc.startsWith(`${REDIRECT}?code=`)).toBe(true);
    const locUrl = new URL(loc);
    expect(locUrl.searchParams.get("state")).toBe(flow.state);
    const code = locUrl.searchParams.get("code") ?? "";

    const tokenReply = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(tokenReply.status).toBe(200);
    expect(tokenReply.headers["cache-control"]).toBe("no-store");
    expect(tokenReply.headers["set-cookie"]).toBeUndefined();
    const out = JSON.parse(tokenReply.body) as CliTokenResponse;
    expect(out.token).toMatch(/^dm_pat_/);
    const rows = await meta.tokens.list({ memberId: owner.id });
    expect(rows.map((r) => r.id)).toEqual([out.id]);
    expect(out.name).toBe("<script>laptop</script>");
    expect(out.capability).toBe(ROLE_CAPABILITY.owner);
    expect(out.origin).toBe(ORIGIN);
    expect(out.member).toEqual({ id: owner.id, email: owner.email, displayName: owner.displayName, role: "owner" });
    expect(out.expiresAt).not.toBeNull();
    const expires = Date.parse(out.expiresAt ?? "");
    expect(Math.abs(expires - (Date.now() + 90 * DAY))).toBeLessThan(60_000);

    const caller = await verifyBearer(meta, out.token, Date.now());
    expect(caller).not.toBeNull();
    expect(caller?.kind).toBe("member");
    expect(caller?.kind === "member" ? caller.member.id : null).toBe(owner.id);
  });

  it('names a member without an email as the "local owner"', async () => {
    const local = await meta.members.create({ email: null, displayName: "Local", role: "editor" });
    member = local;
    const { reply } = await openApproval(newFlow());
    expect(reply.body).toContain("act as Local (local owner) on this DraftMesh.");
    expect(reply.body).toContain("your role (editor)");
  });
});

describe("rejected query", () => {
  const flow = newFlow();
  const cases: Array<[string, Record<string, string | string[] | undefined>]> = [
    ["localhost redirect", { redirect_uri: `http://localhost:${PORT}/callback` }],
    ["[::1] redirect", { redirect_uri: `http://[::1]:${PORT}/callback` }],
    ["https redirect", { redirect_uri: `https://127.0.0.1:${PORT}/callback` }],
    ["port 80", { redirect_uri: "http://127.0.0.1:80/callback" }],
    ["port below 1024", { redirect_uri: "http://127.0.0.1:1023/callback" }],
    ["port 70000", { redirect_uri: "http://127.0.0.1:70000/callback" }],
    ["leading-zero port", { redirect_uri: "http://127.0.0.1:05555/callback" }],
    ["path /cb", { redirect_uri: `http://127.0.0.1:${PORT}/cb` }],
    ["extra query on redirect_uri", { redirect_uri: `${REDIRECT}?x=1` }],
    ["fragment on redirect_uri", { redirect_uri: `${REDIRECT}#x` }],
    ["other host", { redirect_uri: `http://evil.example:${PORT}/callback` }],
    ["missing redirect_uri", { redirect_uri: undefined }],
    ["missing state", { state: undefined }],
    ["15-character state", { state: "a".repeat(15) }],
    ["state with bad characters", { state: "a".repeat(20) + "!" }],
    ["wrong-length challenge", { code_challenge: flow.challenge.slice(0, 42) }],
    ["missing challenge method", { code_challenge_method: undefined }],
    ["method plain", { code_challenge_method: "plain" }],
    ["duplicated redirect_uri", { redirect_uri: [REDIRECT, REDIRECT] }],
    ["duplicated name", { name: ["a", "b"] }],
  ];
  for (const [label, extra] of cases) {
    it(`${label} → 400 page, no Location`, async () => {
      const reply = await send("GET", query(validParams(flow, extra)));
      expect(reply.status).toBe(400);
      expect(reply.headers.location).toBeUndefined();
      expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(reply.body).toContain("This sign-in link is not valid");
      expect(reply.body).toContain("Run draftmesh login again.");
      expect(reply.body).not.toContain('name="request"');
    });
  }

  it("accepts the edge ports 1024 and 65535", async () => {
    for (const port of [1024, 65535]) {
      const reply = await send("GET", query(validParams(newFlow(), { redirect_uri: `http://127.0.0.1:${port}/callback` })));
      expect(reply.status).toBe(200);
      expect(reply.headers["content-security-policy"]).toContain(`form-action 'self' http://127.0.0.1:${port};`);
    }
  });
});

describe("client name", () => {
  it("strips control characters and cuts to 80, in the page and in token.name", async () => {
    const flow = newFlow();
    const raw = "\u0007my\u0000 laptop\u009f" + "x".repeat(200);
    const expected = ("my laptop" + "x".repeat(200)).slice(0, 80);
    const { reply, request } = await openApproval(flow, { name: raw });
    expect(reply.body).toContain(`&quot;${expected}&quot; is asking`);
    const loc = new URL((await decide(request, "approve")).headers.location ?? "");
    const out = JSON.parse(
      (await exchange({ code: loc.searchParams.get("code"), code_verifier: flow.verifier, redirect_uri: REDIRECT })).body,
    ) as CliTokenResponse;
    expect(out.name).toBe(expected);
    expect(out.name.length).toBe(80);
  });

  it("defaults a missing name to draftmesh CLI", async () => {
    const flow = newFlow();
    const { reply } = await openApproval(flow);
    expect(reply.body).toContain("&quot;draftmesh CLI&quot; is asking");
    const code = await approveFlow(flow);
    expect(code).toBeTruthy();
  });

  it("keeps astral names within mintPat's 80 UTF-16 unit limit (no 500 after the code is burned)", async () => {
    const flow = newFlow();
    const code = await approveFlow(flow, { name: "\u{1F600}".repeat(100) });
    const reply = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(reply.status).toBe(200);
    const out = JSON.parse(reply.body) as CliTokenResponse;
    expect(out.name).toBe("\u{1F600}".repeat(40));
  });

  it("sanitizeClientName: whitespace-only and control-only → default", () => {
    expect(sanitizeClientName("   ")).toBe("draftmesh CLI");
    expect(sanitizeClientName("\u0001\u0002")).toBe("draftmesh CLI");
    expect(sanitizeClientName(null)).toBe("draftmesh CLI");
    expect(sanitizeClientName(" a" + " ".repeat(79) + "b")).toBe("a");
  });
});

describe("signed out", () => {
  it("answers 401 with a sign-in link that returns to the authorize URL", async () => {
    member = null;
    const path = query(validParams(newFlow()));
    const reply = await send("GET", path);
    expect(reply.status).toBe(401);
    expect(reply.headers.location).toBeUndefined();
    expect(reply.body).toContain("Sign in to DraftMesh first");
    const href = /href="([^"]+)"/.exec(reply.body)?.[1] ?? "";
    const decoded = href.replace(/&amp;/g, "&");
    expect(decoded.startsWith("/auth/login?return_to=")).toBe(true);
    expect(new URL(decoded, "http://x").searchParams.get("return_to")).toBe(path);
  });

  it("treats a disabled member as signed out", async () => {
    const editor = await meta.members.create({ email: "e@example.com", displayName: "E", role: "editor", passwordHash: "x" });
    member = (await meta.members.update(editor.id, { disabledAt: clock })) ?? null;
    const reply = await send("GET", query(validParams(newFlow())));
    expect(reply.status).toBe(401);
  });
});

describe("decision", () => {
  it("deny → 303 access_denied with the state; no code exists", async () => {
    const flow = newFlow();
    const { request } = await openApproval(flow);
    const reply = await decide(request, "deny");
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe(`${REDIRECT}?error=access_denied&state=${flow.state}`);
    const tokenReply = await exchange({ code: request, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(tokenReply.status).toBe(400);
    expect(JSON.parse(tokenReply.body)).toEqual({ code: "bad_request", error: "invalid_grant" });
    expect(await meta.tokens.list({ memberId: owner.id })).toEqual([]);
  });

  it("an unknown decision → 400 page, request consumed", async () => {
    const { request } = await openApproval(newFlow());
    const reply = await decide(request, "maybe");
    expect(reply.status).toBe(400);
    expect(reply.headers.location).toBeUndefined();
    const again = await decide(request, "approve");
    expect(again.status).toBe(400);
    expect(again.body).toContain("This approval request expired");
  });

  it("an expired approval request (11 min) → 400 page", async () => {
    const { request } = await openApproval(newFlow());
    clock += CLI_REQUEST_TTL_MS + 60_000;
    const reply = await decide(request, "approve");
    expect(reply.status).toBe(400);
    expect(reply.headers.location).toBeUndefined();
    expect(reply.body).toContain("This approval request expired. Run draftmesh login again.");
  });

  it("a different member → 403, and the request is consumed", async () => {
    const { request } = await openApproval(newFlow());
    member = await meta.members.create({ email: "other@example.com", displayName: "Other", role: "editor", passwordHash: "x" });
    const reply = await decide(request, "approve");
    expect(reply.status).toBe(403);
    expect(reply.headers.location).toBeUndefined();
    member = owner;
    const again = await decide(request, "approve");
    expect(again.status).toBe(400);
  });

  it("a signed-out POST → 403", async () => {
    const { request } = await openApproval(newFlow());
    member = null;
    expect((await decide(request, "approve")).status).toBe(403);
  });

  it("a non-form body → 415 page", async () => {
    const reply = await send("POST", "/cli/authorize", { headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(reply.status).toBe(415);
    expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
  });
});

describe("token grant failures", () => {
  async function wrongVerifier(): Promise<Reply[]> {
    const flow = newFlow();
    const code = await approveFlow(flow);
    const first = await exchange({ code, code_verifier: generateCodeVerifier(), redirect_uri: REDIRECT });
    const retry = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    return [first, retry];
  }
  async function wrongRedirect(): Promise<Reply> {
    const flow = newFlow();
    const code = await approveFlow(flow);
    return exchange({ code, code_verifier: flow.verifier, redirect_uri: "http://127.0.0.1:5556/callback" });
  }
  async function expiredCode(): Promise<Reply> {
    const flow = newFlow();
    const code = await approveFlow(flow);
    clock += CLI_CODE_TTL_MS + 1_000;
    return exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
  }
  async function disabledMember(): Promise<{ reply: Reply; editor: MemberRecord }> {
    const editor = await meta.members.create({ email: "ed@example.com", displayName: "Ed", role: "editor", passwordHash: "x" });
    member = editor;
    const flow = newFlow();
    const code = await approveFlow(flow);
    await meta.members.update(editor.id, { disabledAt: clock });
    return { reply: await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT }), editor };
  }

  const GRANT = JSON.stringify({ code: "bad_request", error: "invalid_grant" });

  it("a wrong verifier burns the code", async () => {
    const [first, retry] = await wrongVerifier();
    expect(first?.status).toBe(400);
    expect(first?.body).toBe(GRANT);
    expect(retry?.status).toBe(400);
    expect(retry?.body).toBe(GRANT);
    expect(await meta.tokens.list({ memberId: owner.id })).toEqual([]);
  });

  it("a wrong redirect_uri → invalid_grant", async () => {
    const reply = await wrongRedirect();
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(GRANT);
  });

  it("a code older than 60 s → invalid_grant", async () => {
    const reply = await expiredCode();
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(GRANT);
  });

  it("a member disabled between approval and exchange → invalid_grant, no token row", async () => {
    const { reply, editor } = await disabledMember();
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(GRANT);
    expect(await meta.tokens.list({ memberId: editor.id })).toEqual([]);
  });

  it("every grant failure answers byte-identical bodies and headers", async () => {
    const replies = [...(await wrongVerifier()), await wrongRedirect(), await expiredCode(), (await disabledMember()).reply];
    for (const r of replies) {
      expect(r.status).toBe(400);
      expect(r.body).toBe(replies[0]?.body);
      expect(r.headers["content-length"]).toBe(replies[0]?.headers["content-length"]);
      expect(r.headers["cache-control"]).toBe("no-store");
    }
  });

  it("a code is single use", async () => {
    const flow = newFlow();
    const code = await approveFlow(flow);
    expect((await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT })).status).toBe(200);
    const again = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(again.status).toBe(400);
    expect(again.body).toBe(GRANT);
  });
});

describe("token body and origin", () => {
  it("text/plain → 415", async () => {
    const reply = await send("POST", "/cli/token", { headers: { "Content-Type": "text/plain" }, body: "{}" });
    expect(reply.status).toBe(415);
    expect(reply.headers["cache-control"]).toBe("no-store");
  });

  it("5 KB (declared) → 413", async () => {
    const body = JSON.stringify({ code: "x".repeat(5000), code_verifier: "v", redirect_uri: REDIRECT });
    const reply = await send("POST", "/cli/token", { headers: { "Content-Type": "application/json" }, body });
    expect(reply.status).toBe(413);
  });

  it("5 KB (chunked, no Content-Length) → 413", async () => {
    const body = JSON.stringify({ code: "x".repeat(5000), code_verifier: "v", redirect_uri: REDIRECT });
    const reply = await send("POST", "/cli/token", { headers: { "Content-Type": "application/json" }, body, chunked: true });
    expect(reply.status).toBe(413);
  });

  it("{} / non-object / non-JSON / non-string fields → invalid_request", async () => {
    const want = JSON.stringify({ code: "bad_request", error: "invalid_request" });
    for (const body of ["{}", "[]", "null", "not json", JSON.stringify({ code: 1, code_verifier: "v", redirect_uri: REDIRECT })]) {
      const reply = await send("POST", "/cli/token", { headers: { "Content-Type": "application/json" }, body });
      expect(reply.status).toBe(400);
      expect(reply.body).toBe(want);
    }
  });

  it("a foreign Origin → 403; our own Origin is allowed", async () => {
    const flow = newFlow();
    const code = await approveFlow(flow);
    const evil = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT }, { Origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(JSON.parse(evil.body)).toEqual({ code: "forbidden" });
    // The refused request did not burn the code (the Origin gate runs before the take).
    const ours = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT }, { Origin: ORIGIN });
    expect(ours.status).toBe(200);
  });

  it(`the ${CLI_TOKEN_RATE_LIMIT + 1}st request in a minute from one address → 429`, async () => {
    for (let i = 0; i < CLI_TOKEN_RATE_LIMIT; i++) {
      const reply = await exchange({});
      expect(reply.status).toBe(400);
    }
    const limited = await exchange({});
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toEqual({ code: "rate_limited" });
    // The window slides: a minute later the address is admitted again.
    clock += 61_000;
    expect((await exchange({})).status).toBe(400);
  });

  it("junk requests at the limit cannot block a CLI holding a live code (one shared proxy address)", async () => {
    const flow = newFlow();
    const code = await approveFlow(flow);
    for (let i = 0; i <= CLI_TOKEN_RATE_LIMIT; i++) await exchange({ code: `junk-${i}`, code_verifier: "v", redirect_uri: REDIRECT });
    expect((await exchange({})).status).toBe(429);
    const ok = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(ok.status).toBe(200);
  });
});

describe("/cli/token client key and bounds", () => {
  async function restart(extra: { trustedProxy?: boolean; rateLimitMaxKeys?: number }): Promise<void> {
    cli.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await startServer(createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "builtin" }), extra);
  }
  const xff = (addr: string): Record<string, string> => ({ "X-Forwarded-For": addr });
  async function spend(headers: Record<string, string> = {}): Promise<void> {
    for (let i = 0; i < CLI_TOKEN_RATE_LIMIT; i++) expect((await exchange({}, headers)).status).toBe(400);
  }

  it("a 429 carries a numeric Retry-After within the window", async () => {
    await spend();
    const limited = await exchange({});
    expect(limited.status).toBe(429);
    const after = Number(limited.headers["retry-after"]);
    expect(after).toBeGreaterThanOrEqual(1);
    expect(after).toBeLessThanOrEqual(60);
  });

  it("ignores X-Forwarded-For by default", async () => {
    await spend(xff("203.0.113.1"));
    expect((await exchange({}, xff("198.51.100.2"))).status).toBe(429);
  });

  it("with trustedProxy keys on the right-most X-Forwarded-For address (the one the proxy appended)", async () => {
    await restart({ trustedProxy: true });
    await spend(xff("junk, 10.0.0.1, 203.0.113.1"));
    // Rotating the client-written entries left of the proxy's changes nothing.
    expect((await exchange({}, xff("10.9.9.9, 203.0.113.1"))).status).toBe(429);
    expect((await exchange({}, xff("203.0.113.1"))).status).toBe(429);
    // Another client behind the same proxy has its own budget, and so does the proxy itself.
    expect((await exchange({}, xff("203.0.113.1, 198.51.100.2"))).status).toBe(400);
    expect((await exchange({})).status).toBe(400);
  });

  it("holds a bounded number of client keys; a new key beyond it is refused", async () => {
    await restart({ trustedProxy: true, rateLimitMaxKeys: 2 });
    expect((await exchange({}, xff("203.0.113.1"))).status).toBe(400);
    expect((await exchange({}, xff("203.0.113.2"))).status).toBe(400);
    expect((await exchange({}, xff("203.0.113.3"))).status).toBe(429);
    expect((await exchange({}, xff("203.0.113.1"))).status).toBe(400);
    clock += 62_000;
    expect((await exchange({}, xff("203.0.113.3"))).status).toBe(400);
  });

  it("a live code is still exchanged when the key map is full", async () => {
    await restart({ trustedProxy: true, rateLimitMaxKeys: 1 });
    expect((await exchange({}, xff("203.0.113.1"))).status).toBe(400);
    const flow = newFlow();
    const code = await approveFlow(flow);
    const ok = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT }, xff("203.0.113.9"));
    expect(ok.status).toBe(200);
  });
});

describe("activity and logs", () => {
  it("appends cli.authorized; no activity row or log line carries the raw token, code, verifier or state", async () => {
    const flow = newFlow();
    const code = await approveFlow(flow);
    const reply = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    const out = JSON.parse(reply.body) as CliTokenResponse;
    const rows = await meta.activity.list({ limit: 100 });
    const authorized = rows.filter((r) => r.action === "cli.authorized");
    expect(authorized).toHaveLength(1);
    expect(authorized[0]).toMatchObject({ actorId: owner.id, actorKind: "member", detail: { tokenId: out.id, name: out.name } });
    expect(rows.some((r) => r.action === "token.created")).toBe(true);
    const haystack = JSON.stringify(rows) + "\n" + logs.join("\n");
    for (const secret of [out.token, code, flow.verifier, flow.state]) {
      expect(haystack).not.toContain(secret);
    }
  });

  it("an activity append failure only logs; the token is still issued", async () => {
    const realAppend = meta.activity.append.bind(meta.activity);
    meta.activity.append = async (input) => {
      if (input.action === "cli.authorized") throw new Error("disk full");
      return realAppend(input);
    };
    const flow = newFlow();
    const code = await approveFlow(flow);
    const reply = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(reply.status).toBe(200);
    expect(logs.some((l) => l.includes("activity append failed"))).toBe(true);
  });
});

describe("errors", () => {
  it("a throwing mintPat → 500 server_error JSON, logged without the code or verifier", async () => {
    cli.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await startServer({
      mintPat: async () => {
        throw new Error("store down");
      },
    });
    const flow = newFlow();
    const code = await approveFlow(flow);
    const reply = await exchange({ code, code_verifier: flow.verifier, redirect_uri: REDIRECT });
    expect(reply.status).toBe(500);
    expect(JSON.parse(reply.body)).toEqual({ code: "server_error" });
    expect(logs.some((l) => l.includes("store down"))).toBe(true);
    const all = logs.join("\n");
    expect(all).not.toContain(code);
    expect(all).not.toContain(flow.verifier);
  });
});

describe("ownsRoute", () => {
  it("is true for exactly GET/POST /cli/authorize and POST /cli/token", () => {
    const table: Array<[string, string, boolean]> = [
      ["GET", "/cli/authorize", true],
      ["POST", "/cli/authorize", true],
      ["POST", "/cli/token", true],
      ["GET", "/cli/token", false],
      ["HEAD", "/cli/authorize", false],
      ["PUT", "/cli/authorize", false],
      ["DELETE", "/cli/token", false],
      ["GET", "/cli/authorize/", false],
      ["GET", "/cli", false],
      ["POST", "/cli/tokens", false],
      ["get", "/cli/authorize", false],
    ];
    for (const [method, path, want] of table) expect(cli.ownsRoute(method, path)).toBe(want);
  });
});
