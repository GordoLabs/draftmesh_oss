// Phase 6 test helper: an in-memory UpstreamIdentityProvider (p6-external-provider), the promoted
// successor of the old `makeFakeWorkOS` test double. It signs people in without any IdP:
// `authorizationUrl` answers with a URL on the DraftMesh origin itself (`<redirectUri>?code&state`),
// so a test's fetch-with-manual-redirects follows it straight to `/auth/callback`.
//
// The PKCE plumbing is really exercised: `completeSignIn` requires a known, single-use code whose
// recorded challenge equals S256(verifier), the same nonce and the same redirect URI, or it throws
// UpstreamAuthError("token_exchange_failed").

import { randomBytes } from "node:crypto";
import { codeChallengeS256, constantTimeEqual } from "../../apps/server/src/auth/pkce.js";
import {
  UpstreamAuthError,
  type ExternalIdentity,
  type ExternalProviderKind,
  type McpAuthorizationServer,
  type UpstreamAuthFailure,
  type UpstreamIdentityProvider,
} from "../../apps/server/src/auth/providers/external-types.js";

export interface FakeAuthUpstream extends UpstreamIdentityProvider {
  /** The identity the NEXT authorize round trip signs in as (null → the IdP answers error=access_denied).
   *  It stays in force for later round trips until changed. */
  nextSignIn(identity: ExternalIdentity | null): void;
  /** Recorded calls (no secrets): which methods ran with which redirectUri/loginHint. */
  readonly calls: ReadonlyArray<{ method: string; detail?: Record<string, unknown> }>;
  /** Make the next authorizationUrl / completeSignIn throw UpstreamAuthError(reason). */
  failNext(method: "authorizationUrl" | "completeSignIn", reason: UpstreamAuthFailure): void;
}

/** Who a fake round trip signs in as before any nextSignIn call. */
export const DEFAULT_FAKE_IDENTITY: Readonly<ExternalIdentity> = Object.freeze({
  subject: "user-1",
  email: "ada@example.com",
  emailVerified: true,
  displayName: "Ada Lovelace",
});

interface IssuedCode {
  state: string;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
  identity: ExternalIdentity;
}

export function createFakeAuthUpstream(opts: {
  kind?: ExternalProviderKind;                 // default "oidc"
  label?: string;                              // default "Test IdP"
  subjectNamespace?: string;                   // default "oidc:https://idp.test"
  signOutUrl?: string | null;                  // default null
  mcp?: McpAuthorizationServer | null;         // default null
} = {}): FakeAuthUpstream {
  const calls: Array<{ method: string; detail?: Record<string, unknown> }> = [];
  const codes = new Map<string, IssuedCode>();
  const failures = new Map<"authorizationUrl" | "completeSignIn", UpstreamAuthFailure>();
  let next: ExternalIdentity | null = { ...DEFAULT_FAKE_IDENTITY };

  const takeFailure = (method: "authorizationUrl" | "completeSignIn"): void => {
    const reason = failures.get(method);
    if (reason === undefined) return;
    failures.delete(method);
    throw new UpstreamAuthError(reason, `fake upstream: ${method} failed (${reason})`);
  };
  const exchangeFailed = (): never => {
    throw new UpstreamAuthError("token_exchange_failed", "fake upstream: code exchange refused");
  };

  return {
    kind: opts.kind ?? "oidc",
    label: opts.label ?? "Test IdP",
    subjectNamespace: opts.subjectNamespace ?? "oidc:https://idp.test",
    calls,

    nextSignIn(identity: ExternalIdentity | null): void {
      next = identity === null ? null : { ...identity };
    },

    failNext(method, reason): void {
      failures.set(method, reason);
    },

    async start(): Promise<void> {
      calls.push({ method: "start" });
    },

    async authorizationUrl(input): Promise<string> {
      const detail: Record<string, unknown> = { redirectUri: input.redirectUri };
      if (input.loginHint !== undefined) detail["loginHint"] = input.loginHint;
      if (input.switchAccount !== undefined) detail["switchAccount"] = input.switchAccount;
      calls.push({ method: "authorizationUrl", detail });
      takeFailure("authorizationUrl");
      const url = new URL(input.redirectUri);
      if (next === null) {
        url.searchParams.set("error", "access_denied");
        url.searchParams.set("state", input.state);
        return url.toString();
      }
      const code = randomBytes(24).toString("base64url");
      codes.set(code, {
        state: input.state,
        nonce: input.nonce,
        codeChallenge: input.codeChallenge,
        redirectUri: input.redirectUri,
        identity: { ...next },
      });
      url.searchParams.set("code", code);
      url.searchParams.set("state", input.state);
      return url.toString();
    },

    async completeSignIn(input): Promise<ExternalIdentity> {
      calls.push({ method: "completeSignIn", detail: { redirectUri: input.redirectUri } });
      takeFailure("completeSignIn");
      const issued = codes.get(input.code);
      if (issued === undefined) return exchangeFailed();
      codes.delete(input.code); // single use, whatever the outcome
      if (!constantTimeEqual(codeChallengeS256(input.codeVerifier), issued.codeChallenge)) return exchangeFailed();
      if (!constantTimeEqual(input.nonce, issued.nonce)) return exchangeFailed();
      if (input.redirectUri !== issued.redirectUri) return exchangeFailed();
      return { ...issued.identity };
    },

    async signOutUrl(input): Promise<string | null> {
      calls.push({
        method: "signOutUrl",
        detail: { ...input },
      });
      return opts.signOutUrl ?? null;
    },

    async mcpAuthorizationServer(input): Promise<McpAuthorizationServer | null> {
      calls.push({ method: "mcpAuthorizationServer", detail: { resourceUri: input.resourceUri } });
      return opts.mcp ?? null;
    },

    async close(): Promise<void> {
      calls.push({ method: "close" });
      codes.clear();
    },
  };
}
