// Phase 6 test helper: an in-process OpenID Connect issuer (p6-oidc).
//
// A node:http server on 127.0.0.1:0 that speaks just enough OIDC for the Docker-free tests of the
// oidc upstream, the external provider, the wiring and e2e: discovery, JWKS, /authorize (PKCE S256,
// single-use 60 s codes), /token (basic / post / public client auth), /userinfo, optional dynamic
// client registration, and /logout. id_tokens are RS256-signed with jose; tamper hooks produce the
// bad tokens the verifier must refuse.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWK, JWTPayload } from "jose";

export interface FakeOidcUser {
  sub: string;
  email?: string | null;
  emailVerified?: boolean | "true" | "false";
  name?: string;
  /** More ID token claims. */
  claims?: Record<string, unknown>;
}
export interface FakeOidcIssuerOptions {
  clientId?: string; // default "draftmesh-test"
  clientSecret?: string | null; // default "test-secret"; null → public client
  authMethods?: Array<"client_secret_basic" | "client_secret_post">; // default both
  registration?: boolean; // default false (registration_endpoint advertised iff true)
  endSession?: boolean; // default true
  userinfo?: boolean; // default true
  issuerPath?: string; // default "" (e.g. "/realms/test")
  user?: FakeOidcUser; // default { sub: "user-1", email: "ada@example.com", emailVerified: true, name: "Ada Lovelace" }
}
export interface FakeIdTokenTamper {
  iss?: string;
  aud?: string | string[];
  azp?: string;
  nonce?: string;
  expSecondsFromNow?: number;
  omitSub?: boolean;
  omitEmail?: boolean;
  omitEmailVerified?: boolean;
  alg?: "HS256" | "none";
  foreignKey?: boolean;
}
export interface FakeOidcIssuer {
  readonly issuer: string; // http://127.0.0.1:<port><issuerPath>
  readonly clientId: string;
  readonly clientSecret: string | null;
  setUser(user: FakeOidcUser | null): void; // null → /authorize answers error=access_denied
  tamperNextIdToken(t: FakeIdTokenTamper): void;
  overrideDiscovery(patch: Record<string, unknown>): void;
  mintAccessToken(c: {
    sub: string;
    aud: string | string[];
    azp?: string;
    iss?: string;
    expSecondsFromNow?: number;
    alg?: "HS256";
  }): Promise<string>;
  readonly requests: ReadonlyArray<{ method: string; path: string }>; // never bodies
  readonly lastTokenRequest: { clientAuth: "basic" | "post" | "none"; redirectUri: string; pkceOk: boolean } | null;
  readonly registeredClients: ReadonlyArray<{ client_id: string; redirect_uris: string[] }>;
  close(): Promise<void>;
}

const KID = "fake-1";
const CODE_TTL_MS = 60_000;
const DEFAULT_USER: FakeOidcUser = {
  sub: "user-1",
  email: "ada@example.com",
  emailVerified: true,
  name: "Ada Lovelace",
};

interface PendingCode {
  user: FakeOidcUser;
  nonce: string | null;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  expiresAt: number;
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function formDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(body);
}

function redirect(res: ServerResponse, target: string, params: Record<string, string>): void {
  const u = new URL(target);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  res.writeHead(302, { location: u.toString() });
  res.end();
}

function claimsForUser(user: FakeOidcUser, omitEmail: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!omitEmail && typeof user.email === "string") out.email = user.email;
  if (!omitEmail && user.emailVerified !== undefined) out.email_verified = user.emailVerified;
  if (user.name !== undefined) out.name = user.name;
  return out;
}

export async function startFakeOidcIssuer(opts: FakeOidcIssuerOptions = {}): Promise<FakeOidcIssuer> {
  const clientId = opts.clientId ?? "draftmesh-test";
  const clientSecret = opts.clientSecret === undefined ? "test-secret" : opts.clientSecret;
  const authMethods = opts.authMethods ?? ["client_secret_basic", "client_secret_post"];
  const registration = opts.registration ?? false;
  const endSession = opts.endSession ?? true;
  const userinfo = opts.userinfo ?? true;
  const issuerPath = (opts.issuerPath ?? "").replace(/\/+$/, "");

  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const foreign = await generateKeyPair("RS256", { extractable: true });
  const publicJwk: JWK = await exportJWK(publicKey);

  let user: FakeOidcUser | null = opts.user ?? { ...DEFAULT_USER };
  let tamper: FakeIdTokenTamper | null = null;
  let discoveryPatch: Record<string, unknown> = {};
  const codes = new Map<string, PendingCode>();
  const accessTokens = new Set<string>();
  const requests: Array<{ method: string; path: string }> = [];
  const registeredClients: Array<{ client_id: string; redirect_uris: string[] }> = [];
  let lastTokenRequest: FakeOidcIssuer["lastTokenRequest"] = null;
  let issuer = "";

  function discoveryDoc(): Record<string, unknown> {
    const doc: Record<string, unknown> = {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
    };
    if (userinfo) doc.userinfo_endpoint = `${issuer}/userinfo`;
    if (endSession) doc.end_session_endpoint = `${issuer}/logout`;
    if (registration) doc.registration_endpoint = `${issuer}/register`;
    doc.response_types_supported = ["code"];
    doc.id_token_signing_alg_values_supported = ["RS256"];
    doc.token_endpoint_auth_methods_supported =
      clientSecret === null ? ["none"] : [...authMethods];
    doc.code_challenge_methods_supported = ["S256"];
    doc.subject_types_supported = ["public"];
    for (const [k, v] of Object.entries(discoveryPatch)) {
      if (v === undefined) delete doc[k];
      else doc[k] = v;
    }
    return doc;
  }

  function knownClient(id: string | null): boolean {
    if (!id) return false;
    return id === clientId || registeredClients.some((c) => c.client_id === id);
  }

  async function signToken(payload: JWTPayload, alg: "RS256" | "HS256" | "none", useForeignKey: boolean): Promise<string> {
    if (alg === "none") {
      return `${b64urlJson({ alg: "none", typ: "JWT" })}.${b64urlJson(payload)}.`;
    }
    if (alg === "HS256") {
      return new SignJWT(payload).setProtectedHeader({ alg: "HS256", typ: "JWT", kid: KID }).sign(randomBytes(32));
    }
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: KID })
      .sign(useForeignKey ? foreign.privateKey : privateKey);
  }

  async function handleAuthorize(url: URL, res: ServerResponse): Promise<void> {
    const q = url.searchParams;
    const redirectUri = q.get("redirect_uri");
    if (
      q.get("response_type") !== "code" ||
      !knownClient(q.get("client_id")) ||
      !redirectUri ||
      !q.get("code_challenge") ||
      q.get("code_challenge_method") !== "S256"
    ) {
      sendText(res, 400, "bad authorization request");
      return;
    }
    const state = q.get("state") ?? "";
    if (user === null) {
      redirect(res, redirectUri, { error: "access_denied", state });
      return;
    }
    const code = randomBytes(24).toString("base64url");
    codes.set(code, {
      user: { ...user },
      nonce: q.get("nonce"),
      codeChallenge: q.get("code_challenge") as string,
      redirectUri,
      clientId: q.get("client_id") as string,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    redirect(res, redirectUri, { code, state });
  }

  async function handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(req));
    const authz = req.headers.authorization ?? "";
    let clientAuth: "basic" | "post" | "none";
    let presentedId: string | null;
    let presentedSecret: string | null;
    if (/^basic /i.test(authz)) {
      clientAuth = "basic";
      const decoded = Buffer.from(authz.slice(6).trim(), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      presentedId = i < 0 ? null : formDecode(decoded.slice(0, i));
      presentedSecret = i < 0 ? null : formDecode(decoded.slice(i + 1));
    } else if (form.has("client_secret")) {
      clientAuth = "post";
      presentedId = form.get("client_id");
      presentedSecret = form.get("client_secret");
    } else {
      clientAuth = "none";
      presentedId = form.get("client_id");
      presentedSecret = null;
    }

    const code = form.get("code") ?? "";
    const pending = codes.get(code);
    codes.delete(code); // single use, even when the exchange then fails
    const redirectUri = form.get("redirect_uri") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const pkceOk =
      pending !== undefined &&
      verifier !== "" &&
      createHash("sha256").update(verifier, "ascii").digest("base64url") === pending.codeChallenge;
    lastTokenRequest = { clientAuth, redirectUri, pkceOk };

    // Client authentication.
    const isDynamic = presentedId !== null && registeredClients.some((c) => c.client_id === presentedId);
    if (isDynamic) {
      if (clientAuth !== "none") return sendJson(res, 400, { error: "invalid_client" });
    } else if (presentedId !== clientId) {
      return sendJson(res, 400, { error: "invalid_client" });
    } else if (clientSecret === null) {
      if (clientAuth !== "none") return sendJson(res, 400, { error: "invalid_client" });
    } else {
      const allowed =
        (clientAuth === "basic" && authMethods.includes("client_secret_basic")) ||
        (clientAuth === "post" && authMethods.includes("client_secret_post"));
      if (!allowed || presentedSecret !== clientSecret) return sendJson(res, 400, { error: "invalid_client" });
    }

    if (form.get("grant_type") !== "authorization_code") return sendJson(res, 400, { error: "unsupported_grant_type" });
    if (!pending || pending.expiresAt < Date.now()) return sendJson(res, 400, { error: "invalid_grant" });
    if (pending.clientId !== presentedId) return sendJson(res, 400, { error: "invalid_grant" });
    if (pending.redirectUri !== redirectUri) return sendJson(res, 400, { error: "invalid_grant" });
    if (!pkceOk) return sendJson(res, 400, { error: "invalid_grant" });

    const t = tamper ?? {};
    tamper = null;
    const nowS = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: t.iss ?? issuer,
      aud: t.aud ?? pending.clientId,
      sub: pending.user.sub,
      iat: nowS,
      exp: nowS + (t.expSecondsFromNow ?? 300),
      ...claimsForUser(pending.user, t.omitEmail === true),
      ...pending.user.claims,
    };
    if (t.omitEmailVerified) delete claims.email_verified;
    if (t.expSecondsFromNow !== undefined && t.expSecondsFromNow < 0) {
      // Keep iat before exp so the only defect is expiry.
      claims.iat = nowS + t.expSecondsFromNow - 300;
    }
    const nonce = t.nonce ?? pending.nonce;
    if (nonce !== null && nonce !== undefined) claims.nonce = nonce;
    if (t.azp !== undefined) claims.azp = t.azp;
    if (t.omitSub) delete claims.sub;

    const idToken = await signToken(claims as JWTPayload, t.alg ?? "RS256", t.foreignKey === true);
    const accessToken = randomBytes(24).toString("base64url");
    accessTokens.add(accessToken);
    sendJson(res, 200, { access_token: accessToken, id_token: idToken, token_type: "Bearer", expires_in: 300 });
  }

  function handleUserinfo(req: IncomingMessage, res: ServerResponse): void {
    const authz = req.headers.authorization ?? "";
    const m = /^bearer (.+)$/i.exec(authz);
    const presented = m?.[1]?.trim();
    if (presented === undefined || !accessTokens.has(presented) || user === null) {
      res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' });
      res.end();
      return;
    }
    const body: Record<string, unknown> = { sub: user.sub };
    if (typeof user.email === "string") body.email = user.email;
    if (user.emailVerified !== undefined) body.email_verified = user.emailVerified;
    if (user.name !== undefined) body.name = user.name;
    sendJson(res, 200, body);
  }

  async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "invalid_client_metadata" });
    }
    const uris = (parsed as { redirect_uris?: unknown } | null)?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string")) {
      return sendJson(res, 400, { error: "invalid_redirect_uri" });
    }
    const client = { client_id: `dyn-${registeredClients.length + 1}`, redirect_uris: uris as string[] };
    registeredClients.push(client);
    sendJson(res, 201, { ...client, token_endpoint_auth_method: "none" });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    requests.push({ method, path: url.pathname });
    const route = url.pathname.startsWith(issuerPath) ? url.pathname.slice(issuerPath.length) : null;
    const run = async (): Promise<void> => {
      if (route === "/.well-known/openid-configuration" && method === "GET") return sendJson(res, 200, discoveryDoc());
      if (route === "/jwks" && method === "GET") {
        return sendJson(res, 200, { keys: [{ ...publicJwk, kid: KID, alg: "RS256", use: "sig" }] });
      }
      if (route === "/authorize" && method === "GET") return handleAuthorize(url, res);
      if (route === "/token" && method === "POST") return handleToken(req, res);
      if (route === "/userinfo" && userinfo && (method === "GET" || method === "POST")) return handleUserinfo(req, res);
      if (route === "/register" && registration && method === "POST") return handleRegister(req, res);
      if (route === "/logout" && method === "GET") return sendText(res, 200, "signed out");
      sendText(res, 404, "not found");
    };
    run().catch(() => {
      if (!res.headersSent) sendText(res, 500, "fake issuer error");
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  issuer = `http://127.0.0.1:${port}${issuerPath}`;

  return {
    get issuer() {
      return issuer;
    },
    clientId,
    clientSecret,
    setUser(next) {
      user = next === null ? null : { ...next };
    },
    tamperNextIdToken(t) {
      tamper = { ...t };
    },
    overrideDiscovery(patch) {
      discoveryPatch = { ...discoveryPatch, ...patch };
    },
    async mintAccessToken(c) {
      const nowS = Math.floor(Date.now() / 1000);
      const payload: JWTPayload = {
        iss: c.iss ?? issuer,
        aud: c.aud,
        sub: c.sub,
        iat: nowS,
        exp: nowS + (c.expSecondsFromNow ?? 300),
      };
      if (c.azp !== undefined) (payload as Record<string, unknown>).azp = c.azp;
      return signToken(payload, c.alg ?? "RS256", false);
    },
    get requests() {
      return requests;
    },
    get lastTokenRequest() {
      return lastTokenRequest;
    },
    get registeredClients() {
      return registeredClients;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
