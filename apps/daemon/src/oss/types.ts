// Phase 2 shared contract: daemon-side OSS types (store URLs §6, config §7, seams §8).
// Verbatim from p2-interfaces; `mcpAddCommand` is the one implemented function.

import type * as http from "node:http";
import type { Duplex } from "node:stream";
import type { MetaStore, AgentRecord, TokenRecord, InviteRecord, InviteRole, MemberRecord, MetaAgentRole }
  from "@draftmesh/platform/meta/meta-store";
import type { MetaHumanRole } from "@draftmesh/platform/meta/meta-store";
import type { OidcProviderConfig, WorkosProviderConfig, McpAuthorizationServer } from "@draftmesh/server/auth/providers/external-types";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { AuthProvider, AuthProviderKind } from "@draftmesh/server/auth/provider";
import type { OssCaller } from "@draftmesh/server/oss/identity";
import type { OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import type { SessionSockets } from "./session-sockets.js";

// ---------- §6 store URLs ----------

export type StoreUrl =
  | { scheme: "temp"; raw: string; label: string | null; path?: string | null } // "temp:" | "temp:<label>" | "temp:/<rel>" (Phase 3: path under <tmpdir>/draftmesh-<uid>, store-url tempStoreBase)
  | { scheme: "file"; raw: string; path: string }                               // "file:<path>" | "file://<abs>"; resolved against baseDir
  | { scheme: "s3"; raw: string; bucket: string; prefix: string;
      mirror?: boolean; endpoint?: string | null; region?: string | null; forcePathStyle?: boolean | null } // "s3://bucket[/prefix][?…]"
  | { scheme: "github"; raw: string; owner: string; repo: string; ref: string | null; dir: string;
      apiUrl?: string; tokenEnv?: string | null }                              // "github:" | "github://" owner/repo[/dir][#ref][?…]
  | { scheme: "postgres"; raw: string; url: string;
      fromEnv?: boolean; encryption?: "none" | "local" | "kms"; kmsKeyArn?: string | null }; // "postgres://…" | "postgresql://…" | bare "postgres:"
export type StoreScheme = StoreUrl["scheme"];

/** Phase 3 §10 storage fact. Structurally identical to the contracts type host-wiring adds (A14);
 *  kept here until then so the registry can be typed in wave 1. */
export interface WorkspaceStorageFact {
  kind: "temp" | "file" | "s3" | "github" | "postgres";
  /** false = documents are NOT kept (temp: and temp:/<path>). */
  durable: boolean;
  /** Human label: never a credential, query string, absolute path or user name. */
  label: string;
}

export interface StoreRegistry {
  /** Opened once per workspace id and cached (the promise; evicted on rejection). temp:/temp:<label> → a
   *  backend from ONE shared createMemoryVersionStore(); every other scheme opens its adapter package. */
  backendFor(workspace: { id: string; name: string; store: string }): Promise<VersionBackend>;
  /** Sync: parse + template validity only. No longer throws StoreUnavailableError for the five schemes. */
  assertAvailable(store: string, workspaceName: string): void;
  /** "temporary memory store — contents are lost when the server stops" for temp:. */
  describe(store: string): string;
  close(): Promise<void>;
  /** Async boot check: parse and load the adapter package (no network, no open).
   *  StoreUnavailableError("… install @draftmesh/store-<x>") when the package will not load. */
  prepare(store: string, workspaceName: string): Promise<void>;
  /** Non-secret storage fact for the workspace row (§10). */
  storageFact(store: string): WorkspaceStorageFact;
}

// ---------- §7 config ----------

/** How to hand mail to an SMTP server. */
export interface EmailConfig {
  host: string;
  port: number;
  /** starttls: must upgrade before anything is sent. tls: encrypted from the start. none: plain text. */
  security: "starttls" | "tls" | "none";
  username: string | null;       // both or neither
  password: string | null;
  from: { name: string; address: string };
}

export interface OssConfig {
  server: {
    bind: string;                  // default "127.0.0.1"
    port: number;                  // default 4400; 0 = ephemeral (tests)
    publicOrigin: string | null;   // null = derived after listen: http://127.0.0.1:<port> (or http://[::1]:<port>)
    webDist: string | null;        // built SPA dir; null = <repo>/apps/web/dist if it exists, else no UI
    /** Default false. True: behind a proxy that appends to X-Forwarded-For and connects from loopback or a
     *  private/link-local/ULA address; the sign-in rate limits key on the right-most public entry (inner
     *  private hops skipped; IPv6 as the /64) instead of the socket peer. The header from any other peer,
     *  and always when false, is ignored. */
    trustedProxy: boolean;
    /** Default true. False: an owner may not add or remove named datastores (Settings → Storage);
     *  ones already added stay listed and usable for new workspaces. */
    manageDatastores: boolean;
  };
  auth: {
    provider: AuthProviderKind;               // default "none"
    /** Default false. True: people may ask to join, and an owner approves each request. Never true with provider none. */
    allowRegistration: boolean;
    /** Present iff provider === "oidc". */
    oidc?: OidcProviderConfig;
    /** Present iff provider === "workos". */
    workos?: WorkosProviderConfig;
  };
  /** Absent: the server sends no email. */
  email?: EmailConfig;
  meta: { url: string };                      // default "sqlite:./.draftmesh/meta.db"
  /** Directory relative paths resolve against: the config file's dir, else cwd. */
  baseDir: string;
  /** Store for workspaces created at run time (POST /v1/workspaces). DRAFTMESH_STORE ?? "temp:". */
  defaultStore: string;
  /** Config workspaces; with no file: one, named after basename(cwd), store = defaultStore. */
  workspaces: Array<{ name: string; store: string }>;
  maxDocumentBytes: number;                   // default 5_000_000
  configPath: string | null;                  // the file loaded, if any
}

export class ConfigError extends Error { readonly code = "config_invalid" }

// ---------- §8 daemon-side seams ----------

/** /mcp handler: the front has verified a dm_agt_/dm_pat_ bearer and resolved the caller. */
export type OssMcpHandler = (req: http.IncomingMessage, res: http.ServerResponse, caller: OssCaller) => Promise<void>;
/** /v1/instance/* handler. Returns false when the path is not one of its routes (front answers 404). */
export type OssInstanceRoutes = (req: http.IncomingMessage, res: http.ServerResponse, caller: OssCaller) => Promise<boolean>;

export interface OssFrontOptions {
  /** composeHost's inner listener (the `inner` passed to wrapListener). */
  inner: http.RequestListener;
  internalToken: string;
  provider: AuthProvider;
  /** Provider none only: the local owner row. */
  localOwner?: () => Promise<MemberRecord>;
  meta: MetaStore;
  installId: string;
  publicOrigin(): string;
  mcp: OssMcpHandler;
  instanceRoutes: OssInstanceRoutes;
  /** Session providers: tags each authenticated /v1/events upgrade with its session and member. */
  sessionSockets?: Pick<SessionSockets, "tag">;
  now?(): number;
  /** /cli/authorize + /cli/token (browser-approval CLI login). Absent → those paths fall through to inner. */
  cliAuthorize?: OssCliAuthorize;
  /** /mcp OAuth + /.well-known/*. Absent/null → bearer-only /mcp and 404 on every /.well-known/* path. */
  mcpOAuth?: OssMcpOAuth | null;
  /** /oauth/* when this server is its own authorization server. Absent → those paths fall through to inner. */
  oauthRoutes?: OssOAuthRoutes;
  /** /scim/*, where a company's directory sends its people (scim/http.ts). Absent → 404 there. */
  scim?(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}
export interface OssFront {
  listener: http.RequestListener;
  /** For composeHost's wrapUpgrade. */
  upgrade(req: http.IncomingMessage, socket: Duplex, next: () => void): void;
}

// ---------- Phase 6 seams (p6-interfaces §8) ----------

export const CLI_AUTHORIZE_PATH = "/cli/authorize";
export const CLI_TOKEN_PATH = "/cli/token";

export interface OssCliAuthorize {
  /** True exactly for "GET /cli/authorize", "POST /cli/authorize", "POST /cli/token". */
  ownsRoute(method: string, pathname: string): boolean;
  /** Front has applied the Host allowlist; for POST /cli/authorize also the Origin rule.
   *  member: the browser's member (none → local owner; session providers → the cookie session's member), null when signed out.
   *  /cli/token ignores it. */
  handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: { member: MemberRecord | null }): Promise<void>;
}

/** POST /cli/token 200 body. */
export interface CliTokenResponse {
  token: string;                 // dm_pat_… (raw, shown once)
  id: string;                    // TokenRecord.id (logout revokes DELETE /v1/instance/tokens/{id})
  name: string;
  expiresAt: string | null;      // ISO 8601
  capability: string;            // ROLE_CAPABILITY[member.role]
  origin: string;                // publicOrigin()
  member: { id: string; email: string | null; displayName: string; role: MetaHumanRole };
}

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";

/** DraftMesh's own OAuth endpoints for /mcp (mcp-authorize.ts): the same contract as OssCliAuthorize,
 *  with /oauth/token and /oauth/register ignoring `member`. */
export type OssOAuthRoutes = OssCliAuthorize;

export const MCP_RESOURCE_PATH = "/mcp";
export type McpOAuthVerdict =
  | { ok: true; caller: Extract<OssCaller, { via: "oauth" }> }
  | { ok: false; status: 401; reason: "invalid_token" }
  | { ok: false; status: 403; reason: "not_a_member" | "member_disabled" };

export interface OssMcpOAuth {
  /** The AS /mcp advertises now, or null (bearer-only). Non-null is cached; null is re-asked at most every 30 s. */
  authorizationServer(): Promise<Pick<McpAuthorizationServer, "issuer"> | null>;
  /** Any GET/HEAD under /.well-known/: answers and returns true for the four OAuth paths when enabled; false otherwise (front → 404 JSON). */
  serveWellKnown(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean>;
  /** WWW-Authenticate value for a 401 on /mcp (bare `Bearer realm="draftmesh"` when disabled). */
  challenge(error?: "invalid_token"): Promise<string>;
  /** Verifies an OAuth access token: the identity provider's JWT, or this server's own dm_oat_. Anything else → {ok:false, status:401, reason:"invalid_token"}. */
  verify(raw: string): Promise<McpOAuthVerdict>;
}

/** Shared by the /v1/instance routes and `draftmesh agent add`. */
export interface InstanceAdmin {
  /**
   * Member disable: revoke every session and personal token of `memberId`, and disable every
   * active agent whose `worksFor` is the member, revoking its tokens. Re-enabling the member does
   * NOT re-enable those agents (a cascade disable is indistinguishable from a manual one).
   */
  revokeMemberCredentials(memberId: string, at: number): Promise<{
    revokedSessions: number;
    revokedTokens: number;
    disabledAgentIds: string[];
    revokedAgentTokens: number;
    /** Apps the member connected with this server's own OAuth. */
    revokedApps: number;
  }>;
  createAgent(input: { name: string; role?: MetaAgentRole; worksFor: string | null; createdBy: string; ttlDays?: number | null }):
    Promise<{ agent: AgentRecord; token: TokenRecord; rawToken: string; mcpCommand: string }>;
  mintPat(input: { member: MemberRecord; name: string; ttlDays?: number | null }): Promise<{ token: TokenRecord; rawToken: string }>;
  createInvite(input: { email: string | null; role: InviteRole; createdBy: string; ttlDays?: number }):
    Promise<{ invite: InviteRecord; url: string }>;
}

/** POSIX shell word: bare when it holds only safe characters, else single-quoted. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_.:\/@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `claude mcp add --transport http <name> <origin>/mcp --header 'Authorization: Bearer <token>'` */
export function mcpAddCommand(publicOrigin: string, rawToken: string, serverName = "draftmesh"): string {
  const url = `${publicOrigin.replace(/\/+$/, "")}/mcp`;
  return `claude mcp add --transport http ${shellWord(serverName)} ${shellWord(url)} --header ${shellWord(`Authorization: Bearer ${rawToken}`)}`;
}

export interface OssServerHandle {
  port: number;
  publicOrigin: string;
  installId: string;
  internalToken: string;
  meta: MetaStore;
  close(): Promise<void>;
}
