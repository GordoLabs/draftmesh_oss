/**
 * Agent HTTP policy, before dispatch. Authentication belongs to the host.
 *
 * Pass the URL already parsed by http.ts, or an equivalent raw request URL.
 * Match dispatch's raw workspace suffixes and decoded document segments; never
 * decode the whole pathname, trim slashes, or split a decoded segment again.
 * Interior "//" runs collapse first, as dispatch does (issue #1656).
 */
import { collapseInteriorSeparators } from "@draftmesh/contracts";

export type AgentRouteClass =
  | "workspace-list" | "workspace-register"
  | "document-list" | "document-read" | "document-history" | "document-questions"
  | "document-save" | "marker-add" | "marker-patch" | "document-summary"
  | "asset-read" | "marker-query" | "search" | "map" | "export" | "import"
  | "diagnostic-read" | "inbox-wait"
  | "agent-sessions" | "workspace-lifecycle" | "cloud" | "device-auth"
  | "usage-ping" | "identity-read" | "identity" | "settings" | "account" | "connect" | "skill-install"
  | "google" | "conflicts"
  | "sharing" | "diagnostics"
  | "inbox-handoff" | "approval" | "rollback" | "host-metadata"
  | "api-tokens" | "token-self-revoke" | "events"
  | "document-delete" | "document-restore" | "deleted-list"
  | "document-rename" | "policy-read" | "policy-write" | "unknown";

type RoutePolicy = "allow" | "document-policy" | "deny";

/**
 * Hosted personal and registered-agent REST credentials share one closed
 * route policy. Authorization still happens in the cloud DocStore resolver;
 * this table only answers whether a token is ever allowed to reach a route.
 * A newly-added route class is a compile error here until its token posture is
 * chosen explicitly.
 */
export const API_TOKEN_ROUTE_POLICY: Readonly<Record<AgentRouteClass, RoutePolicy>> = {
  "workspace-list": "allow",
  "workspace-register": "deny",
  "document-list": "allow",
  "document-read": "allow",
  "document-history": "allow",
  "document-questions": "allow",
  "document-save": "allow",
  "marker-add": "allow",
  "marker-patch": "allow",
  "document-summary": "allow",
  "asset-read": "allow",
  "marker-query": "allow",
  search: "allow",
  map: "allow",
  export: "allow",
  // #1506: `draftmesh ws import` — POST /v1/workspaces/{ws}/import. Reaching
  // the route is all this grants: the resolver forwards `importFiles` only to
  // a person's own unbound token at edit or above (`allowImport`), and
  // refuses a bound token and a registered agent.
  import: "allow",
  "diagnostic-read": "deny",
  "inbox-wait": "deny",
  "agent-sessions": "deny",
  "workspace-lifecycle": "deny",
  cloud: "deny",
  "device-auth": "deny",
  "identity-read": "allow",
  identity: "deny",
  settings: "deny",
  "usage-ping": "deny",
  account: "deny",
  connect: "deny",
  "skill-install": "deny",
  google: "deny",
  conflicts: "deny",
  sharing: "deny",
  diagnostics: "deny",
  "inbox-handoff": "deny",
  // Phase 4: reaching the route is all this grants; the workspace policy decorator decides each call (human_required / forbidden).
  approval: "document-policy",
  // Phase 4: reaching the route is all this grants; the workspace policy decorator decides each call (human_required / forbidden).
  rollback: "document-policy",
  // Phase 4: reaching the route is all this grants; the workspace policy decorator decides each call (human_required / forbidden).
  "document-rename": "document-policy",
  // Phase 4: GET /v1/workspaces/{ws}/policy. The seam itself checks the caller may read the workspace.
  "policy-read": "allow",
  // Phase 4: PUT /v1/workspaces/{ws}/policy. Owner-only, through a session: never a token or an agent.
  "policy-write": "deny",
  "host-metadata": "deny",
  "api-tokens": "deny",
  // #1407: `draftmesh logout` — DELETE /v1/auth/cli-token, the presenting
  // token revoking ITSELF and nothing else (the handler reads no id). Every
  // other token-management act stays denied above.
  "token-self-revoke": "allow",
  events: "deny",
  // Issue #1648 (specs/document-delete-design.md D3, D4, §4): the three
  // delete routes, classified only with the switch on (`documentDelete`).
  // Reaching a route is all this grants: the resolver forwards `remove`,
  // `restoreDeleted` and `listDeleted` only to a person's own unbound token at
  // Edit (`allowDelete`) acting as a person who may
  // (D2), and refuses a token bound to a personal agent and every agent.
  "document-delete": "allow",
  "document-restore": "allow",
  "deleted-list": "allow",
  unknown: "deny",
};

/**
 * Issue #1648 (spec D22): what the classifier knows of the host's switches.
 * `documentDelete` off (the default), the three delete routes classify
 * exactly as before the build — `unknown`, so a token is refused there as it
 * was — and dispatch serves them as before too.
 */
export interface RouteClassFlags {
  documentDelete?: boolean;
}

export type ApiTokenRouteDecision =
  | { kind: "allow"; routeClass: AgentRouteClass; workspaceId?: string }
  | { kind: "deny"; routeClass: AgentRouteClass; workspaceId?: string };

function apiTokenDecision(routeClass: AgentRouteClass, workspaceId?: string): ApiTokenRouteDecision {
  const policy = API_TOKEN_ROUTE_POLICY[routeClass];
  let kind: ApiTokenRouteDecision["kind"];
  switch (policy) {
    case "deny":
      kind = "deny";
      break;
    case "allow":
    // Phase 4: "document-policy" admits the token to the route; the workspace
    // policy decorator behind the store then decides each call.
    case "document-policy":
      kind = "allow";
      break;
    default: {
      const unreachable: never = policy;
      throw new Error(`unhandled route policy: ${String(unreachable)}`);
    }
  }
  return { kind, routeClass, ...(workspaceId !== undefined ? { workspaceId } : {}) };
}

function decode(segment: string): string | null {
  try { return decodeURIComponent(segment); } catch { return null; }
}

function family(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + "/");
}

/**
 * Classify a request into its agent route class. Public health/callbacks and
 * events upgrades have separate host policy.
 */
function classifyAgentRoute<T>(
  method: string | undefined,
  input: URL | string,
  decision: (routeClass: AgentRouteClass, workspaceId?: string) => T,
  flags: RouteClassFlags = {},
): T {
  const deleteOn = flags.documentDelete === true;
  let url: URL;
  try { url = typeof input === "string" ? new URL(input, "http://127.0.0.1") : input; }
  catch { return decision("unknown"); }
  const path = url.pathname;
  if (path === "/v1/workspaces") {
    if (method === "GET") return decision("workspace-list");
    if (method === "POST") return decision("workspace-register");
    return decision("workspace-lifecycle");
  }
  if (method === "GET" && (path === "/v1/diagnostics/health" || path === "/v1/diagnostics/records")) return decision("diagnostic-read");
  if (path === "/v1/agent-inbox/wait" && method === "GET") return decision("inbox-wait");
  if (path === "/v1/identity" && method === "GET") return decision("identity-read");
  // #1407: DELETE only. A token POSTing here (minting a token) stays unknown → denied.
  if (path === "/v1/auth/cli-token" && method === "DELETE") return decision("token-self-revoke");
  // These are top-level lifecycle endpoints, not workspace IDs.
  if (path === "/v1/workspaces/attach-cloud" || path === "/v1/workspaces/adopt-cloud") return decision("cloud");

  const deniedFamilies: ReadonlyArray<readonly [string, AgentRouteClass]> = [
    ["/v1/agent-sessions", "agent-sessions"], ["/v1/cloud", "cloud"],
    ["/v1/cloud-auth", "device-auth"], ["/v1/identity", "identity"],
    ["/v1/usage-ping", "usage-ping"], ["/v1/settings", "settings"], ["/v1/account", "account"],
    ["/v1/connect", "connect"], ["/v1/skill-install-targets", "skill-install"],
    ["/v1/google-auth", "google"], ["/v1/conflicts", "conflicts"],
    ["/v1/diagnostics", "diagnostics"],
    ["/v1/agent-inbox/handoff", "inbox-handoff"], ["/v1/info", "host-metadata"],
    ["/v1/api-tokens", "api-tokens"],
    ["/v1/events", "events"],
  ];
  for (const [prefix, routeClass] of deniedFamilies) {
    if (family(path, prefix)) return decision(routeClass);
  }

  const prefix = "/v1/workspaces/";
  if (!path.startsWith(prefix)) return decision("unknown");
  const tail = path.slice(prefix.length);
  const slash = tail.indexOf("/");
  const workspaceId = decode(slash < 0 ? tail : tail.slice(0, slash));
  if (workspaceId === null || workspaceId === "") return decision("unknown");
  if (slash < 0) return decision("workspace-lifecycle", workspaceId);
  const suffix = tail.slice(slash);
  const atWorkspace = (routeClass: AgentRouteClass): T => decision(routeClass, workspaceId);

  const workspaceReads: Readonly<Record<string, AgentRouteClass>> = {
    "/markers": "marker-query", "/map": "map", "/export": "export",
  };
  if (method === "GET" && workspaceReads[suffix] !== undefined) return atWorkspace(workspaceReads[suffix]);
  if (suffix === "/search" && method === "POST") return atWorkspace("search");
  if (suffix === "/import" && method === "POST") return atWorkspace("import");
  if (suffix.startsWith("/assets/") && suffix.length > "/assets/".length && method === "GET") return atWorkspace("asset-read");
  // Issue #1648 (§4.3): the route table's `workspaces.deleted` entry, GET on
  // the exact path (raw, as the table matches it).
  if (deleteOn && suffix === "/deleted" && method === "GET") return atWorkspace("deleted-list");
  if (suffix === "/docs" || suffix === "/docs/") return atWorkspace(method === "GET" ? "document-list" : "unknown");
  // Phase 4: the policy file door (routes/policy-file.ts), the exact path
  // only, ahead of the workspace families below so it can never fall into one.
  if (suffix === "/policy") {
    if (method === "GET") return atWorkspace("policy-read");
    if (method === "PUT") return atWorkspace("policy-write");
    return atWorkspace("unknown");
  }

  // Phase 4: rename (the exact path the route table serves) is
  // document-policy; anything under it stays workspace-lifecycle.
  if (suffix === "/rename") return atWorkspace("document-rename");
  if (!suffix.startsWith("/docs/")) {
    const deniedWorkspaceFamilies: ReadonlyArray<readonly [string, AgentRouteClass]> = [
      ["/rename", "workspace-lifecycle"], ["/state", "cloud"], ["/session", "cloud"],
      ["/sync", "cloud"], ["/conflicts", "conflicts"],
      ["/google-ref", "google"], ["/google-snapshot", "google"], ["/google-slide", "google"],
      ["/mentionables", "sharing"],
      ["/install-skill", "skill-install"],
      ["/skill-install-status", "skill-install"],
    ];
    for (const [route, routeClass] of deniedWorkspaceFamilies) {
      if (family(suffix, route)) return atWorkspace(routeClass);
    }
    return atWorkspace("unknown");
  }

  const segments: string[] = [];
  for (const raw of collapseInteriorSeparators(suffix.slice("/docs/".length)).split("/")) {
    const segment = decode(raw);
    if (segment === null) return atWorkspace("unknown");
    segments.push(segment);
  }
  const last = segments.at(-1);
  const penultimate = segments.at(-2);
  // This order is http.ts's dispatch order, not a normalized suffix match.
  if (segments.length >= 2 && last === "approvals") return atWorkspace("approval");
  if (segments.length >= 2 && last === "markers") return atWorkspace(method === "POST" ? "marker-add" : "unknown");
  if (segments.length >= 3 && penultimate === "markers") return atWorkspace(method === "PATCH" ? "marker-patch" : "unknown");
  if (segments.length >= 2 && last === "summary") return atWorkspace(method === "PUT" ? "document-summary" : "unknown");
  if (segments.length >= 2 && last === "history") return atWorkspace(method === "GET" ? "document-history" : "unknown");
  if (segments.length >= 2 && last === "questions") return atWorkspace(method === "GET" ? "document-questions" : "unknown");
  if (segments.length >= 2 && last === "rollback") return atWorkspace("rollback");
  // Issue #1648 (§4.2, §4.1): dispatch's next two tests (routes/docs.ts) —
  // `POST …/{path}/restore`, then a `DELETE` of the document itself.
  if (deleteOn && segments.length >= 2 && last === "restore" && method === "POST") return atWorkspace("document-restore");
  if (deleteOn && method === "DELETE") return atWorkspace("document-delete");
  if (method === "GET") return atWorkspace("document-read");
  // Queries claiming the historical/export handlers are GET-only in dispatch.
  if (method === "PUT" && !url.searchParams.has("versionId") && !url.searchParams.has("export")) return atWorkspace("document-save");
  return atWorkspace("unknown");
}


export function classifyApiTokenRoute(
  method: string | undefined,
  input: URL | string,
  flags: RouteClassFlags = {},
): ApiTokenRouteDecision {
  return classifyAgentRoute(method, input, apiTokenDecision, flags);
}
