// dm_agt_ / dm_pat_ bearer verification for the OSS front and MCP door (p2-interfaces §9, last
// paragraph). A raw token is hashed once and looked up by its sha256; nothing else about it is
// compared, so there is no timing oracle beyond the hash lookup. Unknown, revoked, expired,
// kind-mismatched, or inactive-owner tokens all answer null.

import type * as http from "node:http";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import type { OssCaller } from "@draftmesh/server/oss/identity";
import { hashSessionToken } from "@draftmesh/server/auth/session-token";

export const AGENT_TOKEN_PREFIX = "dm_agt_";
export const PAT_TOKEN_PREFIX = "dm_pat_";

/** Touch lastUsedAt at most once per this many ms per token. */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;

/** A raw credential longer than this is not one we minted; refuse it before hashing. */
const MAX_RAW_TOKEN_LENGTH = 512;

/** Throttle state for `tokens.touch`; bounded so a flood of distinct tokens cannot grow it forever. */
const lastTouch = new Map<string, number>();
const MAX_TOUCH_ENTRIES = 10_000;

/** True when `raw` carries one of the two prefixes this server mints. */
export function isDmBearer(raw: string): boolean {
  return raw.startsWith(AGENT_TOKEN_PREFIX) || raw.startsWith(PAT_TOKEN_PREFIX);
}

/**
 * The credential of an `Authorization: Bearer <token>` header: the scheme is case-insensitive,
 * exactly one space separates it from a non-empty token with no whitespace. Absent, multi-valued
 * or any other shape → null.
 */
export function bearerFrom(headers: http.IncomingHttpHeaders): string | null {
  const value: unknown = headers.authorization;
  if (typeof value !== "string") return null;
  const match = /^bearer ([^\s]+)$/i.exec(value);
  return match?.[1] ?? null;
}

function touchThrottled(meta: MetaStore, tokenId: string, now: number): void {
  const last = lastTouch.get(tokenId);
  if (last !== undefined && now - last < TOKEN_TOUCH_INTERVAL_MS && now >= last) return;
  if (lastTouch.size >= MAX_TOUCH_ENTRIES && last === undefined) lastTouch.clear();
  lastTouch.set(tokenId, now);
  try {
    void Promise.resolve(meta.tokens.touch(tokenId, now)).catch(() => {});
  } catch {
    // Best effort: a touch failure never fails authentication.
  }
}

/**
 * Verify a raw `dm_agt_`/`dm_pat_` token against MetaStore. The token row's kind must match the
 * prefix; it must be unrevoked and unexpired at `now`; an agent token's agent and a PAT's member
 * must exist and be active. Store errors propagate (the front answers 500).
 */
export async function verifyBearer(meta: MetaStore, raw: string, now: number): Promise<OssCaller | null> {
  let kind: "agent" | "pat";
  if (raw.startsWith(AGENT_TOKEN_PREFIX)) kind = "agent";
  else if (raw.startsWith(PAT_TOKEN_PREFIX)) kind = "pat";
  else return null;
  if (raw.length > MAX_RAW_TOKEN_LENGTH || raw.length <= AGENT_TOKEN_PREFIX.length) return null;

  const token = await meta.tokens.getByHash(hashSessionToken(raw));
  if (token === null) return null;
  if (token.kind !== kind) return null;
  if (token.revokedAt !== null) return null;
  if (token.expiresAt !== null && token.expiresAt <= now) return null;

  if (kind === "agent") {
    if (token.agentId === null) return null;
    const agent = await meta.agents.get(token.agentId);
    if (agent === null || agent.disabledAt !== null) return null;
    touchThrottled(meta, token.id, now);
    return { kind: "agent", agent, token };
  }

  if (token.memberId === null) return null;
  const member = await meta.members.get(token.memberId);
  if (member === null || member.disabledAt !== null) return null;
  touchThrottled(meta, token.id, now);
  return { kind: "member", via: "pat", member, token };
}
