/**
 * The OSS `builtin` AuthProvider (p2-interfaces §4): email + password accounts held in the
 * MetaStore, cookie sessions, and server-rendered pages for first-run owner setup, sign-in,
 * sign-out, invite acceptance, password reset by email (when ctx.sendEmail exists) and
 * (auth.allowRegistration) requests to join. Logic lives in
 * `builtin-core.ts`; HTML and form handling in `builtin-pages.ts`. This file composes them into the provider the front door calls.
 *
 * First run: `start()` mints a one-time setup token and prints its link through `ctx.log` (the
 * operator's terminal). Each restart before the owner exists prints a new link and invalidates the
 * previous one.
 */

import type * as http from "node:http";
import type {
  AuthenticatedMember,
  AuthMeBody,
  AuthProvider,
  AuthProviderContext,
} from "../provider.js";
import { sanitizeReturnTo } from "../return-to.js";
import { createBuiltinAuthCore } from "./builtin-core.js";
import { createBuiltinRoutes } from "./builtin-pages.js";

export interface BuiltinAuthProviderOptions {
  /**
   * server.trustedProxy: from a proxy-range peer, key the failed-login limiter on the right-most
   * public X-Forwarded-For entry (client-rate-limit.ts) instead of the proxy's address. Default false.
   */
  trustedProxy?: boolean;
  /** auth.allowRegistration: serve /auth/register, where people ask to join and an owner approves. Default false. */
  allowRegistration?: boolean;
}

export function createBuiltinAuthProvider(ctx: AuthProviderContext, opts: BuiltinAuthProviderOptions = {}): AuthProvider {
  const core = createBuiltinAuthCore(ctx);
  const routes = createBuiltinRoutes(core, ctx, {
    trustedProxy: opts.trustedProxy === true,
    allowRegistration: opts.allowRegistration === true,
  });

  const authenticate = async (req: http.IncomingMessage): Promise<AuthenticatedMember | null> => {
    try {
      return await core.authenticateCookie(req.headers.cookie);
    } catch {
      // Contract: never throws on bad input. A store failure reads as "not signed in".
      return null;
    }
  };

  return {
    kind: "builtin",
    browserSessions: true,

    async start(): Promise<void> {
      if (!(await core.setupRequired())) return;
      const { url } = await core.issueSetupToken();
      ctx.log("DraftMesh has no owner yet. Open this link to create the owner account (one use, valid 24 hours):");
      ctx.log(url);
    },

    authenticate,

    ownsRoute: routes.ownsRoute,
    handleRoute: routes.handleRoute,

    async signInRedirect(req: http.IncomingMessage): Promise<string | null> {
      if (await core.setupRequired()) return "/auth/setup";
      return `/auth/login?return_to=${encodeURIComponent(sanitizeReturnTo(req.url) ?? "/")}`;
    },

    async me(req: http.IncomingMessage): Promise<AuthMeBody | null> {
      const auth = await authenticate(req);
      // A builtin member always has an email; the web's /v1/auth/me parser rejects an empty one.
      if (auth === null || typeof auth.member.email !== "string" || auth.member.email === "") {
        return { signedIn: false };
      }
      return {
        signedIn: true,
        user: { id: auth.member.id, email: auth.member.email, name: auth.member.displayName },
        organizationId: ctx.installId,
        organizationName: null,
      };
    },

    async close(): Promise<void> {
      // Nothing to release: the MetaStore belongs to the composition root.
    },
  };
}
