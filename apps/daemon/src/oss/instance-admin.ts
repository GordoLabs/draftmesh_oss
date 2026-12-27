// Phase 2 (instance-admin unit): the ONE place an OSS instance mints credentials and invites.
//
// Shared by the `/v1/instance/*` routes (instance-routes.ts) and the `draftmesh agent add` CLI, so
// both doors validate, hash, expire and audit the same way. Every raw secret minted here is
// returned to the caller exactly once and stored only as its sha256 (`hashSessionToken`); nothing
// token-derived (not even the display prefix) is written to the activity log.

import {
  DEFAULT_AGENT_CREDENTIAL_TTL_MS,
  DEFAULT_API_TOKEN_TTL_MS,
  hashSessionToken,
  mintAgentToken,
  mintApiToken,
  mintSessionToken,
} from "@draftmesh/server/auth/session-token";
import type { AuthProviderKind } from "@draftmesh/server/auth/provider";
import {
  MetaConflictError,
  type InviteRole,
  type MetaAgentRole,
  type MetaStore,
} from "@draftmesh/platform/meta/meta-store";
import { AGENT_ROLES, DEFAULT_AGENT_ROLE } from "@draftmesh/engine/policy/types";
import { mcpAddCommand, type InstanceAdmin } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_INVITE_TTL_DAYS = 7;
export const MAX_PAT_TTL_DAYS = 365;
/** Backstop on agent credential and invite lifetimes: ten years. */
export const MAX_AGENT_TTL_DAYS = 3650;
export const MAX_NAME_LENGTH = 80;

export type InstanceAdminErrorCode =
  | "invalid_name"
  | "name_taken"
  | "invalid_email"
  | "invalid_role"
  | "invalid_ttl"
  | "provider_has_no_invites";

export class InstanceAdminError extends Error {
  readonly code: InstanceAdminErrorCode;
  constructor(code: InstanceAdminErrorCode, message?: string) {
    super(message ?? `instance admin: ${code}`);
    this.name = "InstanceAdminError";
    this.code = code;
  }
}

export function isInstanceAdminError(value: unknown): value is InstanceAdminError {
  return value instanceof InstanceAdminError;
}

const AGENT_NAME_RE = /^[A-Za-z0-9 ._-]+$/;
// Deliberately simple: one @, no whitespace, a dot in the domain. The builtin provider binds the
// invite to this address at acceptance (email_mismatch), so this only rejects obvious junk.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Agent name: trimmed, 1..80, letters/digits/space/`._-`. Throws `invalid_name`. */
export function normalizeAgentName(raw: unknown): string {
  if (typeof raw !== "string") throw new InstanceAdminError("invalid_name", "Agent name must be a string.");
  const name = raw.trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || !AGENT_NAME_RE.test(name)) {
    throw new InstanceAdminError(
      "invalid_name",
      "Agent name must be 1-80 characters: letters, digits, spaces, '.', '_' or '-'.",
    );
  }
  return name;
}

/** Token name: trimmed, 1..80, no control characters. Throws `invalid_name`. */
export function normalizeTokenName(raw: unknown): string {
  if (typeof raw !== "string") throw new InstanceAdminError("invalid_name", "Token name must be a string.");
  const name = raw.trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || CONTROL_RE.test(name)) {
    throw new InstanceAdminError("invalid_name", "Token name must be 1-80 characters.");
  }
  return name;
}

export function isAgentRole(value: unknown): value is MetaAgentRole {
  return typeof value === "string" && (AGENT_ROLES as readonly string[]).includes(value);
}

export function isInviteRole(value: unknown): value is InviteRole {
  return value === "editor" || value === "commenter";
}

/** null/undefined → the default; otherwise a whole number of days in 1..maxDays (`invalid_ttl`). */
function lifetimeMs(ttlDays: number | null | undefined, defaultMs: number, maxDays: number): number {
  if (ttlDays === undefined || ttlDays === null) return defaultMs;
  if (typeof ttlDays !== "number" || !Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > maxDays) {
    throw new InstanceAdminError("invalid_ttl", `ttlDays must be a whole number from 1 to ${maxDays}.`);
  }
  return ttlDays * DAY_MS;
}

export interface InstanceAdminOptions {
  meta: MetaStore;
  /** The public origin (no trailing slash). A getter: port 0 resolves after listen. */
  publicOrigin: () => string;
  providerKind: AuthProviderKind;
  now?: () => number;
  /**
   * Called after every browser session of `memberId` was revoked (member disable), so the host
   * can close live connections those sessions opened (the /v1/events sockets). Best effort: a
   * throwing hook never fails the revocation.
   */
  onMemberSessionsRevoked?: (memberId: string) => void;
}

/** What `revokeMemberCredentials` cut. */
export interface RevokedMemberCredentials {
  revokedSessions: number;
  /** The member's own personal API tokens. */
  revokedTokens: number;
  /** Active agents whose `worksFor` is the member, now disabled. */
  disabledAgentIds: string[];
  /** Tokens of those agents, now revoked. */
  revokedAgentTokens: number;
  /** Apps the member connected with this server's own OAuth. */
  revokedApps: number;
}

export function createInstanceAdmin(opts: InstanceAdminOptions): InstanceAdmin {
  const { meta } = opts;
  const now = opts.now ?? Date.now;
  const origin = (): string => opts.publicOrigin().replace(/\/+$/, "");

  return {
    async revokeMemberCredentials(memberId, at) {
      // Disabling must cut every live credential the member holds, not only future sign-ins:
      // browser sessions, personal API tokens, connected apps, and the agents that act for them (with their tokens).
      const revokedSessions = await meta.sessions.revokeAllForMember(memberId, at);
      try {
        opts.onMemberSessionsRevoked?.(memberId);
      } catch {
        // Closing live connections is best effort; the sessions are already revoked.
      }
      let revokedTokens = 0;
      for (const token of await meta.tokens.list({ memberId })) {
        if (token.kind === "pat" && token.revokedAt === null && (await meta.tokens.revoke(token.id, at))) revokedTokens++;
      }
      const revokedApps = await meta.oauthGrants.revokeAllForMember(memberId, at);
      const disabledAgentIds: string[] = [];
      let revokedAgentTokens = 0;
      for (const agent of await meta.agents.list()) {
        if (agent.worksFor !== memberId || agent.disabledAt !== null) continue;
        const updated = await meta.agents.update(agent.id, { disabledAt: at });
        if (updated !== null) disabledAgentIds.push(agent.id);
        for (const token of await meta.tokens.list({ agentId: agent.id })) {
          if (token.revokedAt === null && (await meta.tokens.revoke(token.id, at))) revokedAgentTokens++;
        }
      }
      return { revokedSessions, revokedTokens, disabledAgentIds, revokedAgentTokens, revokedApps };
    },

    async createAgent(input) {
      const name = normalizeAgentName(input.name);
      const role: unknown = input.role ?? DEFAULT_AGENT_ROLE;
      if (!isAgentRole(role)) throw new InstanceAdminError("invalid_role", "Unknown agent role.");
      const lifetime = lifetimeMs(input.ttlDays, DEFAULT_AGENT_CREDENTIAL_TTL_MS, MAX_AGENT_TTL_DAYS);
      const at = now();
      const rawToken = mintAgentToken();
      let created: Awaited<ReturnType<MetaStore["createAgentWithToken"]>>;
      try {
        created = await meta.createAgentWithToken({
          agent: { name, role, worksFor: input.worksFor, createdBy: input.createdBy },
          token: {
            tokenHash: hashSessionToken(rawToken),
            prefix: rawToken.slice(0, 12),
            name: `agent:${name}`,
            createdBy: input.createdBy,
            expiresAt: at + lifetime,
          },
        });
      } catch (err) {
        if (err instanceof MetaConflictError && err.reason === "agent_name_taken") {
          throw new InstanceAdminError("name_taken", `An active agent named "${name}" already exists.`);
        }
        throw err;
      }
      await meta.activity.append({
        actorId: input.createdBy,
        actorKind: "member",
        action: "agent.created",
        detail: {
          agentId: created.agent.id,
          name: created.agent.name,
          role: created.agent.role,
          tokenId: created.token.id,
        },
        at,
      });
      return {
        agent: created.agent,
        token: created.token,
        rawToken,
        mcpCommand: mcpAddCommand(origin(), rawToken),
      };
    },

    async mintPat(input) {
      const name = normalizeTokenName(input.name);
      const lifetime = lifetimeMs(input.ttlDays, DEFAULT_API_TOKEN_TTL_MS, MAX_PAT_TTL_DAYS);
      const at = now();
      const rawToken = mintApiToken();
      const token = await meta.tokens.create({
        kind: "pat",
        tokenHash: hashSessionToken(rawToken),
        prefix: rawToken.slice(0, 12),
        name,
        memberId: input.member.id,
        agentId: null,
        createdBy: input.member.id,
        expiresAt: at + lifetime,
      });
      await meta.activity.append({
        actorId: input.member.id,
        actorKind: "member",
        action: "token.created",
        detail: { tokenId: token.id, kind: "pat", name: token.name, expiresAt: token.expiresAt },
        at,
      });
      return { token, rawToken };
    },

    async createInvite(input) {
      // Every sign-in provider admits people by invite; only none (one local owner) has none.
      if (opts.providerKind === "none") {
        throw new InstanceAdminError(
          "provider_has_no_invites",
          "Invites need sign-in; this server uses auth.provider none.",
        );
      }
      let email: string | null = null;
      const rawEmail: unknown = input.email;
      if (rawEmail !== null && rawEmail !== undefined) {
        if (typeof rawEmail !== "string") throw new InstanceAdminError("invalid_email", "Email must be a string.");
        const normalized = rawEmail.trim().toLowerCase();
        if (normalized.length > 0) {
          if (normalized.length > 254 || !EMAIL_RE.test(normalized)) {
            throw new InstanceAdminError("invalid_email", "That email address is not valid.");
          }
          email = normalized;
        }
      }
      const role: unknown = input.role;
      if (!isInviteRole(role)) {
        throw new InstanceAdminError("invalid_role", "An invite's role must be editor or commenter.");
      }
      const lifetime = lifetimeMs(input.ttlDays, DEFAULT_INVITE_TTL_DAYS * DAY_MS, MAX_PAT_TTL_DAYS);
      const at = now();
      const raw = mintSessionToken();
      const invite = await meta.invites.create({
        tokenHash: hashSessionToken(raw),
        email,
        role,
        createdBy: input.createdBy,
        expiresAt: at + lifetime,
      });
      await meta.activity.append({
        actorId: input.createdBy,
        actorKind: "member",
        action: "invite.created",
        detail: { inviteId: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt },
        at,
      });
      return { invite, url: `${origin()}/auth/invite?token=${raw}` };
    },
  };
}
