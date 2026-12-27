// Phase 2 (instance-admin unit): the owner-gated `/v1/instance/*` JSON routes (p2-interfaces §10):
// members, invites, registration requests, agents, personal API tokens and connected apps. The Settings UI over them is Phase 5.
// Named datastores (Settings → Storage): GET for any member; POST/DELETE owner-only
// (manage_storage) and behind the operator switch server.manageDatastores.
//
// The front (§9) has already authenticated the caller, applied the Host allowlist, the Origin rule
// for cookie callers and the internal-bearer requirement; nothing here re-implements those.
//
// Invariants:
//  - An agent caller is refused (403 api_token_not_permitted) before ANY routing, so no agent learns
//    which paths exist.
//  - Changing who the people are (members, invites, requests to join, the directory) needs the owner's own sign-in, never
//    their token: a program holding one could otherwise invite itself, join as a person and make the
//    decisions the policy leaves to people.
//  - Owner-only verbs are decided by the policy floor table (ROLE_DEFAULTS[role][manage_*]), never by
//    comparing role strings.
//  - Records are serialized field by field: no passwordHash, no externalSubject, no tokenHash, ever. A raw secret appears
//    only in the single 201 that minted it (POST agents / POST tokens / POST directory / the invite url).
//  - Every mutation appends an activity row naming the calling member; no row carries a secret.
//  - A datastore's store URL never leaves the server: not in a response, an error detail (beyond
//    the already-masked StoreUrlError message), a log line or an activity row.

import type * as http from "node:http";
import {
  HUMAN_ROLES,
  ROLE_DEFAULTS,
  type FloorAction,
  type HumanRole,
} from "@draftmesh/engine/policy/types";
import {
  MetaConflictError,
  type AgentRecord,
  type InviteRecord,
  type MemberRecord,
  type MetaAgentRole,
  type MetaStore,
  type OAuthGrantRecord,
  type RegistrationRecord,
  type TokenRecord,
} from "@draftmesh/platform/meta/meta-store";
import type { AuthProviderKind } from "@draftmesh/server/auth/provider";
import { REGISTRATION_TTL_MS } from "@draftmesh/server/auth/providers/builtin-core";
import type { OssCaller } from "@draftmesh/server/oss/identity";
import type { SyncErrorCode } from "@draftmesh/contracts";
import { errorEnvelope, tryDecodeSegment } from "../routes/respond.js";
import {
  DEFAULT_DATASTORE_ID,
  isDatastoreCatalogError,
  normalizeDatastoreName,
  settingsStoreRefusal,
  unquotedStoreUrlError,
  type DatastoreCatalog,
  type DatastoreRecord,
} from "./datastores.js";
import { isAgentRole, isInstanceAdminError, isInviteRole, normalizeAgentName } from "./instance-admin.js";
import type { ScimDirectory } from "./scim/directory.js";
import { parseStoreUrl } from "./store-url.js";
import type { InstanceAdmin, OssInstanceRoutes, OssMcpOAuth, StoreRegistry, WorkspaceStorageFact } from "./types.js";

export const MAX_INSTANCE_BODY_BYTES = 16 * 1024;

export const SELF_CHANGE_REFUSAL = "You cannot change your own role or disable yourself.";
export const SIGN_IN_TO_CHANGE_PEOPLE =
  "A personal token can't invite people or change members. Do it signed in to DraftMesh in a browser, in Settings → Members.";
export const LAST_OWNER_REFUSAL =
  "That change would leave this server without an active owner: it is the last owner.";

export const ALREADY_MEMBER_REFUSAL =
  "Someone with this email address is already a member. Decline this request.";

export const DATASTORES_DISABLED_REFUSAL =
  "Adding and removing datastores is turned off on this server by its operator (server.manageDatastores).";

export interface InstanceDatastoreOptions {
  catalog: DatastoreCatalog;
  registry: Pick<StoreRegistry, "storageFact" | "assertAvailable" | "prepare">;
  /** config.defaultStore: the built-in "default" datastore. */
  defaultStore: string;
  /** server.manageDatastores: false refuses POST/DELETE (GET still lists). */
  manageable: boolean;
}

export interface InstanceRoutesOptions {
  admin: InstanceAdmin;
  meta: MetaStore;
  providerKind: AuthProviderKind;
  /** auth.allowRegistration. Requests already waiting stay listed and decidable when it is off. */
  allowRegistration?: boolean;
  /** Absent: /v1/instance/datastores is not served (404). */
  datastores?: InstanceDatastoreOptions;
  /** Where apps connect, and the OAuth they can use there. Absent: /v1/instance/connections is not served (404). */
  mcp?: { url(): string; oauth: Pick<OssMcpOAuth, "authorizationServer"> | null };
  /** Where a company's directory sends its people. Absent: this server's sign-in has no use for it. */
  directory?: { url(): string; scim: Pick<ScimDirectory, "status" | "issueToken" | "setJoinRole" | "turnOff"> };
  now?: () => number;
}

type MemberCaller = Extract<OssCaller, { kind: "member" }>;

function isHumanRole(value: unknown): value is HumanRole {
  return typeof value === "string" && (HUMAN_ROLES as readonly string[]).includes(value);
}
type JsonObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Wire shapes (built field by field — never a spread of a stored record)
// ---------------------------------------------------------------------------

function memberJson(m: MemberRecord): JsonObject {
  return {
    id: m.id,
    email: m.email,
    displayName: m.displayName,
    role: m.role,
    disabled: m.disabledAt !== null,
    createdAt: m.createdAt,
  };
}

function inviteJson(i: InviteRecord): JsonObject {
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    createdBy: i.createdBy,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
    acceptedAt: i.acceptedAt,
    acceptedBy: i.acceptedBy,
    revokedAt: i.revokedAt,
  };
}

function registrationJson(r: RegistrationRecord): JsonObject {
  return {
    id: r.id,
    code: r.code,
    email: r.email,
    emailVerified: r.emailVerified,
    displayName: r.displayName,
    createdAt: r.createdAt,
  };
}

function agentJson(a: AgentRecord): JsonObject {
  return {
    id: a.id,
    name: a.name,
    role: a.role,
    worksFor: a.worksFor,
    createdBy: a.createdBy,
    createdAt: a.createdAt,
    disabled: a.disabledAt !== null,
    disabledAt: a.disabledAt,
  };
}

function tokenJson(t: TokenRecord): JsonObject {
  return {
    id: t.id,
    kind: t.kind,
    prefix: t.prefix,
    name: t.name,
    memberId: t.memberId,
    agentId: t.agentId,
    createdBy: t.createdBy,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    lastUsedAt: t.lastUsedAt,
    revokedAt: t.revokedAt,
  };
}

/** clientId stays out: it is long, opaque and says nothing clientName and redirectHost do not. */
function connectionJson(g: OAuthGrantRecord): JsonObject {
  return {
    id: g.id,
    name: g.clientName,
    redirectHost: g.redirectHost,
    memberId: g.memberId,
    createdAt: g.createdAt,
    lastUsedAt: g.lastUsedAt,
    expiresAt: g.expiresAt,
  };
}

const STORE_KINDS: ReadonlySet<string> = new Set(["temp", "file", "s3", "github", "postgres"]);

/** The non-secret fact for a stored store; never throws (an unparseable value lists as unavailable). */
function safeFact(registry: InstanceDatastoreOptions["registry"], store: string): WorkspaceStorageFact {
  try {
    return registry.storageFact(store);
  } catch {
    const scheme = /^\s*([a-z0-9]+)/i.exec(store)?.[1]?.toLowerCase().replace(/^postgresql$/, "postgres") ?? "";
    const kind = (STORE_KINDS.has(scheme) ? scheme : "file") as WorkspaceStorageFact["kind"];
    return { kind, durable: false, label: "unavailable store" };
  }
}

function datastoreJson(
  d: { id: string; name: string; createdAt: number | null; builtin: boolean },
  fact: WorkspaceStorageFact,
): JsonObject {
  return {
    id: d.id,
    name: d.name,
    kind: fact.kind,
    durable: fact.durable,
    label: fact.label,
    builtin: d.builtin,
    createdAt: d.createdAt,
  };
}

function addedDatastoreJson(registry: InstanceDatastoreOptions["registry"], r: DatastoreRecord): JsonObject {
  return datastoreJson({ id: r.id, name: r.name, createdAt: r.createdAt, builtin: false }, safeFact(registry, r.store));
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function send(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

interface ErrorExtras {
  reason?: string;
  detail?: string;
  /** Overrides the house status for this code (e.g. feature_unavailable answered as 409). */
  status?: number;
}

function sendError(res: http.ServerResponse, code: SyncErrorCode, extras: ErrorExtras = {}): void {
  const env = errorEnvelope(code, undefined, extras.detail);
  const body: JsonObject = { ...(env.body as JsonObject) };
  if (extras.reason !== undefined) body["reason"] = extras.reason;
  send(res, extras.status ?? env.status, body);
}

/** Refuse without reading the body: drain it so the connection stays usable, then answer. */
function refuse(req: http.IncomingMessage, res: http.ServerResponse, code: SyncErrorCode, extras: ErrorExtras = {}): void {
  req.resume();
  sendError(res, code, extras);
}

/**
 * Read a JSON object body of at most MAX_INSTANCE_BODY_BYTES whose keys are all in `allowed`.
 * Answers the error itself and resolves null on any failure.
 */
function readJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowed: readonly string[],
): Promise<JsonObject | null> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_INSTANCE_BODY_BYTES) {
    refuse(req, res, "payload_too_large");
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: JsonObject | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return; // over the limit: keep draining, discard
      total += chunk.length;
      if (total > MAX_INSTANCE_BODY_BYTES) {
        chunks.length = 0;
        sendError(res, "payload_too_large");
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => {
      if (!settled) sendError(res, "server_error");
      finish(null);
    });
    req.on("end", () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        sendError(res, "invalid_json", { detail: "The request body must be a JSON object." });
        finish(null);
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendError(res, "invalid_json", { detail: "The request body must be a JSON object." });
        finish(null);
        return;
      }
      const obj = parsed as JsonObject;
      const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        sendError(res, "bad_request", { detail: `Unknown field: ${unknown.map((k) => JSON.stringify(k)).join(", ")}.` });
        finish(null);
        return;
      }
      finish(obj);
    });
  });
}

function badRequest(res: http.ServerResponse, detail: string): void {
  sendError(res, "bad_request", { detail });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

const ROUTE_RE = /^\/v1\/instance\/(members|invites|registrations|agents|tokens|connections|datastores|directory)(?:\/([^/]+))?$/;

type Resource = "members" | "invites" | "registrations" | "agents" | "tokens" | "connections" | "datastores" | "directory";

export function createInstanceRoutes(opts: InstanceRoutesOptions): OssInstanceRoutes {
  const { admin, meta } = opts;
  const now = opts.now ?? Date.now;

  const may = (caller: MemberCaller, action: FloorAction): boolean =>
    ROLE_DEFAULTS[caller.member.role][action] === "allow";

  const capabilityTooLow = (req: http.IncomingMessage, res: http.ServerResponse): void =>
    refuse(req, res, "forbidden", { reason: "capability_too_low" });

  const audit = async (caller: MemberCaller, action: string, detail: JsonObject): Promise<void> => {
    await meta.activity.append({ actorId: caller.member.id, actorKind: "member", action, detail, at: now() });
  };

  // ---- members ----

  async function patchMember(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    // (1) Self first, so a sole owner can never demote or disable themself, whatever else holds.
    if (id === caller.member.id) {
      refuse(req, res, "forbidden", { detail: SELF_CHANGE_REFUSAL });
      return;
    }
    // (2) Permission.
    if (!may(caller, "manage_members")) {
      capabilityTooLow(req, res);
      return;
    }
    const body = await readJsonObject(req, res, ["role", "disabled"]);
    if (body === null) return;
    const rawRole = body["role"];
    const rawDisabled = body["disabled"];
    if (rawRole !== undefined && !isHumanRole(rawRole)) {
      badRequest(res, "role must be owner, editor or commenter.");
      return;
    }
    if (rawDisabled !== undefined && typeof rawDisabled !== "boolean") {
      badRequest(res, "disabled must be true or false.");
      return;
    }
    const role: HumanRole | undefined = isHumanRole(rawRole) ? rawRole : undefined;
    const disabled: boolean | undefined = typeof rawDisabled === "boolean" ? rawDisabled : undefined;
    if (role === undefined && disabled === undefined) {
      badRequest(res, "Nothing to change: send role and/or disabled.");
      return;
    }
    const target = await meta.members.get(id);
    if (target === null) {
      sendError(res, "not_found");
      return;
    }
    const at = now();
    const patch: { role?: HumanRole; disabledAt?: number | null } = {};
    if (role !== undefined) patch.role = role;
    if (disabled !== undefined) patch.disabledAt = disabled ? (target.disabledAt ?? at) : null;
    // (3) The MetaStore holds the last-owner rule atomically (a race between two owners).
    let updated: MemberRecord | null;
    try {
      updated = await meta.members.update(id, patch);
    } catch (err) {
      if (err instanceof MetaConflictError && err.reason === "last_owner") {
        sendError(res, "already_exists", { detail: LAST_OWNER_REFUSAL });
        return;
      }
      throw err;
    }
    if (updated === null) {
      sendError(res, "not_found");
      return;
    }
    // Disabling must cut every live credential the member holds, not only future sign-ins:
    // sessions (and their live sockets), personal tokens, and the agents that work for them.
    const cut = disabled === true ? await admin.revokeMemberCredentials(id, at) : null;
    await audit(caller, "member.updated", {
      memberId: id,
      ...(role !== undefined ? { role, previousRole: target.role } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
      ...(cut !== null
        ? {
            revokedSessions: cut.revokedSessions,
            revokedTokens: cut.revokedTokens,
            disabledAgents: cut.disabledAgentIds,
            revokedAgentTokens: cut.revokedAgentTokens,
            revokedApps: cut.revokedApps,
          }
        : {}),
    });
    send(res, 200, { member: memberJson(updated) });
  }

  // ---- invites ----

  async function createInvite(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller): Promise<void> {
    if (!may(caller, "manage_members")) {
      capabilityTooLow(req, res);
      return;
    }
    if (opts.providerKind === "none") {
      refuse(req, res, "feature_unavailable", {
        status: 409,
        detail: "Invites need sign-in; this server uses auth.provider none.",
      });
      return;
    }
    const body = await readJsonObject(req, res, ["email", "role"]);
    if (body === null) return;
    const rawEmail = body["email"];
    if (rawEmail !== undefined && rawEmail !== null && typeof rawEmail !== "string") {
      badRequest(res, "email must be a string.");
      return;
    }
    const email: string | null = typeof rawEmail === "string" ? rawEmail : null;
    const role = body["role"];
    if (!isInviteRole(role)) {
      badRequest(res, "role must be editor or commenter.");
      return;
    }
    // The admin appends invite.created (actor = createdBy).
    const { invite, url } = await admin.createInvite({ email, role, createdBy: caller.member.id });
    send(res, 201, { invite: inviteJson(invite), url });
  }

  async function revokeInvite(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    if (!may(caller, "manage_members")) {
      capabilityTooLow(req, res);
      return;
    }
    req.resume();
    if (!(await meta.invites.revoke(id, now()))) {
      sendError(res, "not_found");
      return;
    }
    await audit(caller, "invite.revoked", { inviteId: id });
    send(res, 200, { ok: true });
  }

  // ---- registrations (requests to join) ----

  async function approveRegistration(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    const body = await readJsonObject(req, res, ["role"]);
    if (body === null) return;
    const role = body["role"];
    if (!isInviteRole(role)) {
      badRequest(res, "role must be editor or commenter.");
      return;
    }
    const result = await meta.approveRegistration({ id, role, now: now() });
    if (!result.ok) {
      if (result.error === "not_found") sendError(res, "not_found");
      else sendError(res, "already_exists", { detail: ALREADY_MEMBER_REFUSAL });
      return;
    }
    await audit(caller, "registration.approved", { registrationId: id, memberId: result.member.id, role });
    send(res, 200, { member: memberJson(result.member) });
  }

  async function declineRegistration(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    req.resume();
    const removed = await meta.registrations.remove(id);
    if (removed === null) {
      sendError(res, "not_found");
      return;
    }
    await audit(caller, "registration.declined", { registrationId: id, email: removed.email });
    send(res, 200, { ok: true });
  }

  // ---- agents ----

  async function createAgent(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller): Promise<void> {
    if (!may(caller, "manage_credentials")) {
      capabilityTooLow(req, res);
      return;
    }
    const body = await readJsonObject(req, res, ["name", "role"]);
    if (body === null) return;
    const rawRole = body["role"];
    if (rawRole !== undefined && !isAgentRole(rawRole)) {
      badRequest(res, "role must be reader, reviewer or collaborator.");
      return;
    }
    const role: MetaAgentRole | undefined = isAgentRole(rawRole) ? rawRole : undefined;
    // The admin appends agent.created (actor = createdBy). The raw token is shown once, here.
    const created = await admin.createAgent({
      name: body["name"] as string,
      ...(role !== undefined ? { role } : {}),
      worksFor: null,
      createdBy: caller.member.id,
    });
    send(res, 201, { agent: agentJson(created.agent), token: created.rawToken, mcpCommand: created.mcpCommand });
  }

  async function patchAgent(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    if (!may(caller, "manage_credentials")) {
      capabilityTooLow(req, res);
      return;
    }
    const body = await readJsonObject(req, res, ["role", "disabled", "name"]);
    if (body === null) return;
    const rawRole = body["role"];
    const rawDisabled = body["disabled"];
    if (rawRole !== undefined && !isAgentRole(rawRole)) {
      badRequest(res, "role must be reader, reviewer or collaborator.");
      return;
    }
    if (rawDisabled !== undefined && typeof rawDisabled !== "boolean") {
      badRequest(res, "disabled must be true or false.");
      return;
    }
    const role: MetaAgentRole | undefined = isAgentRole(rawRole) ? rawRole : undefined;
    const disabled: boolean | undefined = typeof rawDisabled === "boolean" ? rawDisabled : undefined;
    const name = body["name"] !== undefined ? normalizeAgentName(body["name"]) : undefined;
    if (role === undefined && disabled === undefined && name === undefined) {
      badRequest(res, "Nothing to change: send role, disabled and/or name.");
      return;
    }
    const target = await meta.agents.get(id);
    if (target === null) {
      sendError(res, "not_found");
      return;
    }
    const at = now();
    // Disabling revoked every one of the agent's tokens, and the web no longer offers Enable: an
    // agent re-enabled with no live token would read as active while nothing could act as it.
    // Refuse before changing anything (a name or role in the same body is not applied either).
    if (disabled === false && target.disabledAt !== null) {
      const live = (await meta.tokens.list({ agentId: id })).some(
        (t) => t.revokedAt === null && (t.expiresAt === null || t.expiresAt > at),
      );
      if (!live) {
        sendError(res, "feature_unavailable", {
          status: 409,
          reason: "agent_credential_revoked",
          detail: "This agent's token was revoked when it was disabled, so it cannot be re-enabled. Create a new agent instead.",
        });
        return;
      }
    }
    const patch: { role?: MetaAgentRole; disabledAt?: number | null; name?: string } = {};
    if (role !== undefined) patch.role = role;
    if (name !== undefined) patch.name = name;
    if (disabled !== undefined) patch.disabledAt = disabled ? (target.disabledAt ?? at) : null;
    const updated = await meta.agents.update(id, patch);
    if (updated === null) {
      sendError(res, "not_found");
      return;
    }
    let revokedTokens = 0;
    if (disabled === true) {
      for (const token of await meta.tokens.list({ agentId: id })) {
        if (token.revokedAt === null && (await meta.tokens.revoke(token.id, at))) revokedTokens++;
      }
    }
    await audit(caller, "agent.updated", {
      agentId: id,
      ...(role !== undefined ? { role, previousRole: target.role } : {}),
      ...(name !== undefined ? { name, previousName: target.name } : {}),
      ...(disabled !== undefined ? { disabled } : {}),
      ...(disabled === true ? { revokedTokens } : {}),
    });
    send(res, 200, { agent: agentJson(updated) });
  }

  // ---- tokens ----

  async function createToken(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller): Promise<void> {
    const body = await readJsonObject(req, res, ["name", "ttlDays"]);
    if (body === null) return;
    const rawTtl = body["ttlDays"];
    if (rawTtl !== undefined && rawTtl !== null && typeof rawTtl !== "number") {
      badRequest(res, "ttlDays must be a number.");
      return;
    }
    const ttlDays: number | null = typeof rawTtl === "number" ? rawTtl : null;
    // The admin appends token.created (actor = the member). The raw token is shown once, here.
    const { token, rawToken } = await admin.mintPat({
      member: caller.member,
      name: body["name"] as string,
      ttlDays,
    });
    send(res, 201, { token: tokenJson(token), rawToken });
  }

  /** The tokens this caller may see: every token with manage_credentials, else its own PATs. */
  async function visibleTokens(caller: MemberCaller, all: boolean): Promise<TokenRecord[]> {
    if (all && may(caller, "manage_credentials")) return meta.tokens.list();
    return (await meta.tokens.list({ memberId: caller.member.id })).filter(
      (t) => t.kind === "pat" && t.memberId === caller.member.id,
    );
  }

  async function revokeToken(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    req.resume();
    // Someone else's token id is indistinguishable from an unknown one: 404 either way.
    const token = (await visibleTokens(caller, true)).find((t) => t.id === id);
    if (token === undefined) {
      sendError(res, "not_found");
      return;
    }
    if (await meta.tokens.revoke(token.id, now())) {
      await audit(caller, "token.revoked", {
        tokenId: token.id,
        kind: token.kind,
        ...(token.memberId !== null ? { memberId: token.memberId } : {}),
        ...(token.agentId !== null ? { agentId: token.agentId } : {}),
      });
    }
    send(res, 200, { ok: true });
  }

  // ---- connections (apps connected to /mcp with this server's own OAuth) ----

  /** The connections this caller may see: everyone's with manage_credentials, else its own. */
  function visibleConnections(caller: MemberCaller, all: boolean): Promise<OAuthGrantRecord[]> {
    const everyone = all && may(caller, "manage_credentials");
    return meta.oauthGrants.list({ now: now(), ...(everyone ? {} : { memberId: caller.member.id }) });
  }

  async function revokeConnection(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, id: string): Promise<void> {
    req.resume();
    // Someone else's connection is indistinguishable from an unknown one: 404 either way.
    const grant = (await visibleConnections(caller, true)).find((g) => g.id === id);
    if (grant === undefined) {
      sendError(res, "not_found");
      return;
    }
    if (await meta.oauthGrants.revoke(grant.id, now())) {
      await audit(caller, "app.disconnected", { grantId: grant.id, name: grant.clientName, memberId: grant.memberId });
    }
    send(res, 200, { ok: true });
  }

  // ---- datastores ----

  async function listDatastores(ds: InstanceDatastoreOptions): Promise<JsonObject> {
    const builtin = datastoreJson(
      { id: DEFAULT_DATASTORE_ID, name: "Default", createdAt: null, builtin: true },
      safeFact(ds.registry, ds.defaultStore),
    );
    const added = (await ds.catalog.list()).map((r) => addedDatastoreJson(ds.registry, r));
    return { datastores: [builtin, ...added], manageable: ds.manageable };
  }

  /** Owner (manage_storage) and the operator switch, in that order. Answers and returns false on refusal. */
  function mayManageDatastores(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: MemberCaller,
    ds: InstanceDatastoreOptions,
  ): boolean {
    if (!may(caller, "manage_storage")) {
      capabilityTooLow(req, res);
      return false;
    }
    if (!ds.manageable) {
      refuse(req, res, "feature_unavailable", { status: 409, detail: DATASTORES_DISABLED_REFUSAL });
      return false;
    }
    return true;
  }

  async function createDatastore(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: MemberCaller,
    ds: InstanceDatastoreOptions,
  ): Promise<void> {
    if (!mayManageDatastores(req, res, caller, ds)) return;
    const body = await readJsonObject(req, res, ["name", "store"]);
    if (body === null) return;
    // Order: name → name clash → store URL (parse; the masked StoreUrlError message is the detail) →
    // its adapter package → persist. The catalog re-checks the name and the clash atomically.
    let name: string;
    try {
      name = normalizeDatastoreName(body["name"]);
    } catch (err) {
      if (isDatastoreCatalogError(err)) {
        badRequest(res, err.message);
        return;
      }
      throw err;
    }
    const rawStore = body["store"];
    if (typeof rawStore !== "string" || rawStore.trim() === "") {
      badRequest(res, "store must be a non-empty store URL.");
      return;
    }
    const store = rawStore.trim();
    if ((await ds.catalog.list()).some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      sendError(res, "already_exists", { detail: "A datastore already has that name." });
      return;
    }
    const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
    try {
      ds.registry.assertAvailable(store, name);
      // Owner-typed, not operator-written: no option that sends the server's secrets where the caller says.
      const refusal = settingsStoreRefusal(parseStoreUrl(store, "/"));
      if (refusal !== null) {
        badRequest(res, refusal);
        return;
      }
      await ds.registry.prepare(store, name);
    } catch (err) {
      if (codeOf(err) === "store_url_invalid" && err instanceof Error) {
        // Never the quoted input: a pasted keyword DSN or JDBC URL is not masked.
        badRequest(res, unquotedStoreUrlError(err.message));
        return;
      }
      if (codeOf(err) === "store_unavailable" && err instanceof Error) {
        sendError(res, "feature_unavailable", { status: 409, detail: err.message });
        return;
      }
      // Anything else is not known to be masked: never echo or log its message.
      console.error("[draftmesh] /v1/instance/datastores: the store check failed unexpectedly.");
      sendError(res, "server_error");
      return;
    }
    const record = await ds.catalog.create({ name, store, createdBy: caller.member.id });
    const json = addedDatastoreJson(ds.registry, record);
    await audit(caller, "datastore.created", { datastoreId: record.id, name: record.name, kind: json["kind"] });
    send(res, 201, { datastore: json });
  }

  async function removeDatastore(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: MemberCaller,
    ds: InstanceDatastoreOptions,
    id: string,
  ): Promise<void> {
    if (!mayManageDatastores(req, res, caller, ds)) return;
    req.resume();
    if (id === DEFAULT_DATASTORE_ID) {
      badRequest(res, "The built-in default datastore cannot be removed.");
      return;
    }
    const removed = await ds.catalog.remove(id);
    if (removed === null) {
      sendError(res, "not_found");
      return;
    }
    await audit(caller, "datastore.removed", {
      datastoreId: removed.id,
      name: removed.name,
      kind: safeFact(ds.registry, removed.store).kind,
    });
    send(res, 200, { ok: true });
  }

  // ---- directory sync ----

  async function directoryJson(directory: NonNullable<InstanceRoutesOptions["directory"]>): Promise<JsonObject> {
    const { enabled, joinRole, lastUsedAt, people } = await directory.scim.status();
    return { available: true, enabled, url: directory.url(), joinRole, lastUsedAt, people };
  }

  async function serveDirectory(req: http.IncomingMessage, res: http.ServerResponse, caller: MemberCaller, method: string): Promise<boolean> {
    if (method !== "GET" && method !== "POST" && method !== "PATCH" && method !== "DELETE") return false;
    if (!may(caller, "manage_members")) {
      capabilityTooLow(req, res);
      return true;
    }
    const { directory } = opts;
    if (directory === undefined) {
      if (method !== "GET") return false;
      req.resume();
      send(res, 200, { directory: { available: false } });
      return true;
    }
    if (method === "POST" || method === "PATCH") {
      const body = await readJsonObject(req, res, ["role"]);
      if (body === null) return true;
      const role = body["role"];
      if (!isInviteRole(role) && !(role === undefined && method === "POST")) {
        badRequest(res, "role must be editor or commenter.");
        return true;
      }
      if (method === "POST") {
        const replaced = (await directory.scim.status()).enabled;
        const token = await directory.scim.issueToken(isInviteRole(role) ? role : undefined);
        await audit(caller, replaced ? "directory.token_replaced" : "directory.turned_on", {});
        send(res, 201, { directory: await directoryJson(directory), token });
        return true;
      }
      if (!isInviteRole(role) || !(await directory.scim.setJoinRole(role))) {
        sendError(res, "not_found", { detail: "Directory sync is turned off." });
        return true;
      }
      await audit(caller, "directory.role_changed", { role });
    } else {
      req.resume();
      if (method === "DELETE" && (await directory.scim.turnOff())) await audit(caller, "directory.turned_off", {});
    }
    send(res, 200, { directory: await directoryJson(directory) });
    return true;
  }

  // ---- dispatch ----

  async function dispatch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: MemberCaller,
    method: string,
    resource: Resource,
    id: string | null,
    url: URL,
  ): Promise<boolean> {
    const changesPeople =
      method !== "GET" &&
      (resource === "members" || resource === "invites" || resource === "registrations" || resource === "directory");
    if (changesPeople && caller.via !== "session" && caller.via !== "local") {
      refuse(req, res, "forbidden", { reason: "api_token_not_permitted", detail: SIGN_IN_TO_CHANGE_PEOPLE });
      return true;
    }
    switch (resource) {
      case "directory":
        return id === null ? serveDirectory(req, res, caller, method) : false;
      case "members":
        if (id === null && method === "GET") {
          req.resume();
          send(res, 200, { members: (await meta.members.list()).map(memberJson) });
          return true;
        }
        if (id !== null && method === "PATCH") {
          await patchMember(req, res, caller, id);
          return true;
        }
        return false;
      case "invites":
        if (id === null && method === "POST") {
          await createInvite(req, res, caller);
          return true;
        }
        if (id === null && method === "GET") {
          if (!may(caller, "manage_members")) {
            capabilityTooLow(req, res);
            return true;
          }
          req.resume();
          send(res, 200, { invites: (await meta.invites.list()).map(inviteJson) });
          return true;
        }
        if (id !== null && method === "DELETE") {
          await revokeInvite(req, res, caller, id);
          return true;
        }
        return false;
      case "registrations": {
        const known = (id === null && method === "GET") || (id !== null && (method === "POST" || method === "DELETE"));
        if (!known) return false;
        if (!may(caller, "manage_members")) {
          capabilityTooLow(req, res);
          return true;
        }
        if (id === null) {
          req.resume();
          // Expired requests (and their password hashes) go here too, not only when a new one arrives.
          await meta.registrations.deleteExpired(now() - REGISTRATION_TTL_MS);
          send(res, 200, {
            enabled: opts.allowRegistration === true,
            registrations: (await meta.registrations.list()).map(registrationJson),
          });
        } else if (method === "POST") {
          await approveRegistration(req, res, caller, id);
        } else {
          await declineRegistration(req, res, caller, id);
        }
        return true;
      }
      case "agents":
        if (id === null && method === "POST") {
          await createAgent(req, res, caller);
          return true;
        }
        if (id === null && method === "GET") {
          req.resume();
          send(res, 200, { agents: (await meta.agents.list()).map(agentJson) });
          return true;
        }
        if (id !== null && method === "PATCH") {
          await patchAgent(req, res, caller, id);
          return true;
        }
        return false;
      case "tokens":
        if (id === null && method === "POST") {
          await createToken(req, res, caller);
          return true;
        }
        if (id === null && method === "GET") {
          req.resume();
          const tokens = await visibleTokens(caller, url.searchParams.get("all") === "1");
          send(res, 200, { tokens: tokens.map(tokenJson) });
          return true;
        }
        if (id !== null && method === "DELETE") {
          await revokeToken(req, res, caller, id);
          return true;
        }
        return false;
      case "connections": {
        const mcp = opts.mcp;
        if (mcp === undefined) return false;
        if (id === null && method === "GET") {
          req.resume();
          send(res, 200, {
            mcpUrl: mcp.url(),
            // Whether an app can connect with the address alone, by asking the person to approve.
            oauth: mcp.oauth !== null && (await mcp.oauth.authorizationServer()) !== null,
            // Who shows the approval page. Apps the identity provider approved are not in `connections`.
            approvedBy: opts.providerKind === "oidc" || opts.providerKind === "workos" ? "provider" : "draftmesh",
            connections: (await visibleConnections(caller, url.searchParams.get("all") === "1")).map(connectionJson),
          });
          return true;
        }
        if (id !== null && method === "DELETE") {
          await revokeConnection(req, res, caller, id);
          return true;
        }
        return false;
      }
      case "datastores": {
        const ds = opts.datastores;
        if (ds === undefined) return false;
        if (id === null && method === "GET") {
          req.resume();
          send(res, 200, await listDatastores(ds));
          return true;
        }
        if (id === null && method === "POST") {
          await createDatastore(req, res, caller, ds);
          return true;
        }
        if (id !== null && method === "DELETE") {
          await removeDatastore(req, res, caller, ds, id);
          return true;
        }
        return false;
      }
    }
  }

  return async (req, res, caller) => {
    // Agents never reach this surface — refused before any routing or parsing.
    if (caller.kind === "agent") {
      refuse(req, res, "forbidden", { reason: "api_token_not_permitted" });
      return true;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://instance.invalid");
    } catch {
      return false;
    }
    const match = ROUTE_RE.exec(url.pathname);
    if (match === null) return false;
    const resource = match[1] as Resource;
    let id: string | null = null;
    if (match[2] !== undefined) {
      id = tryDecodeSegment(match[2]);
      if (id === null || id.length === 0 || id.includes("/")) return false;
    }
    const method = (req.method ?? "GET").toUpperCase();

    try {
      return await dispatch(req, res, caller, method, resource, id, url);
    } catch (err) {
      req.resume();
      if (isInstanceAdminError(err)) {
        switch (err.code) {
          case "name_taken":
            sendError(res, "already_exists", { detail: err.message });
            break;
          case "provider_has_no_invites":
            sendError(res, "feature_unavailable", { status: 409, detail: err.message });
            break;
          default:
            sendError(res, "bad_request", { detail: err.message });
        }
        return true;
      }
      if (isDatastoreCatalogError(err)) {
        switch (err.code) {
          case "name_taken":
            sendError(res, "already_exists", { detail: err.message });
            break;
          case "name_invalid":
          case "too_many":
            sendError(res, "bad_request", { detail: err.message });
            break;
          default:
            // corrupt / busy: fixed messages that never quote the stored value.
            console.error("[draftmesh] /v1/instance/datastores failed:", err.message);
            sendError(res, "server_error");
        }
        return true;
      }
      if (err instanceof MetaConflictError) {
        sendError(res, "already_exists", {
          detail: err.reason === "agent_name_taken" ? "An active agent already has that name." : err.message,
        });
        return true;
      }
      console.error("[draftmesh] /v1/instance route failed:", err instanceof Error ? err.message : err);
      sendError(res, "server_error");
      return true;
    }
  };
}
