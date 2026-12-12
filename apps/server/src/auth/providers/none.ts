/**
 * Auth provider `none` (p2-interfaces §4): no sign-in at all. Every browser and local caller acts
 * as the single local owner, ensured at boot. Suitable only for a loopback, single-user install;
 * config refuses it elsewhere.
 */

import type * as http from "node:http";
import type { MemberRecord } from "@draftmesh/platform/meta/meta-store";
import type { AuthMeBody, AuthProviderContext, AuthenticatedMember, NoneAuthProvider } from "../provider.js";

export function createNoneAuthProvider(
  ctx: AuthProviderContext,
  opts: { ownerDisplayName: string },
): NoneAuthProvider {
  let cached: MemberRecord | null = null;
  let starting: Promise<void> | null = null;

  const start = (): Promise<void> => {
    if (starting === null) {
      const pending = ctx.meta.ensureLocalOwner(opts.ownerDisplayName).then((row) => {
        cached = row;
      });
      starting = pending;
      // A failed boot may be retried by the next start()/owner() call.
      pending.catch(() => { if (starting === pending) starting = null; });
    }
    return starting;
  };

  return {
    kind: "none",
    browserSessions: false,

    start,

    async owner(): Promise<MemberRecord> {
      if (cached === null) await start();
      const current = cached;
      if (current === null) throw new Error("provider none: local owner unavailable");
      // Re-read by id so a rename (or a builtin claim that upgraded the row) is reflected.
      const fresh = await ctx.meta.members.get(current.id);
      if (fresh !== null && fresh.role === "owner" && fresh.disabledAt === null) {
        cached = fresh;
        return fresh;
      }
      // The cached row is gone, demoted or disabled: ensure (and cache) the current local owner.
      const ensured = await ctx.meta.ensureLocalOwner(opts.ownerDisplayName);
      cached = ensured;
      return ensured;
    },

    async authenticate(_req: http.IncomingMessage): Promise<AuthenticatedMember | null> {
      return null;
    },

    ownsRoute(_method: string, _pathname: string): boolean {
      return false;
    },

    async handleRoute(_req: http.IncomingMessage, _res: http.ServerResponse): Promise<void> {
      throw new Error("provider none owns no routes");
    },

    async signInRedirect(_req: http.IncomingMessage): Promise<string | null> {
      return null;
    },

    async me(_req: http.IncomingMessage): Promise<AuthMeBody | null> {
      return null;
    },

    async close(): Promise<void> {
      // nothing to release
    },
  };
}
