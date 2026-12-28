// Phase 6: the WorkOS AuthKit upstream (UpstreamIdentityProvider over the WorkOS Node SDK).
//
// Sign-in uses three SDK methods: getAuthorizationUrl, authenticateWithCode, getLogoutUrl. With an
// organizationId, listOrganizationMemberships and listUsers read who belongs (directory-sync.ts acts on it).
// DraftMesh owns the session: WorkOS sessions are never sealed, loaded or refreshed, and the
// refresh token in the code-exchange response is dropped on the floor (never stored or logged).
//
// The SDK is loaded lazily by dynamic import, and only when this provider is configured.
// Phase 7: the publish bundle marks @workos-inc/node external and optional, so the default loader goes
// through importOptional (p7-interfaces §4, E13): when the package is absent, start() refuses the boot
// with the OptionalModuleMissingError (install hint, exit 2) instead of serving a dead-end sign-in.
import { OptionalModuleMissingError, importOptional } from "@draftmesh/platform/optional-module";
import { decodeJwt } from "jose";
import {
  UpstreamAuthError,
  type ExternalIdentity,
  type McpAuthorizationServer,
  type UpstreamDirectory,
  type UpstreamIdentityProvider,
  type WorkosProviderConfig,
  type WorkosSdkLike,
  type WorkosUser,
} from "./external-types.js";

/** The feature named in the missing-package message. */
export const WORKOS_SDK_FEATURE = "WorkOS sign-in (auth.provider workos)";

export interface WorkosUpstreamDeps {
  /**
   * Default: dynamic import of the WorkOS SDK (through importOptional), constructed with the api key
   * and client id. A loader that rejects with OptionalModuleMissingError makes start() throw it.
   */
  loadSdk?: () => Promise<WorkosSdkLike>;
  /** For AuthKit metadata. Default globalThis.fetch. */
  fetch?: typeof fetch;
  now?: () => number;
}

const METADATA_TIMEOUT_MS = 10_000;
const METADATA_MAX_BYTES = 256 * 1024;
const METADATA_SUCCESS_TTL_MS = 60 * 60 * 1000;
const METADATA_FAILURE_TTL_MS = 30 * 1000;
const SESSION_ID_RE = /^[A-Za-z0-9_]{1,128}$/;

/** Operator-facing description of an error that never echoes err.message (WorkOS messages can echo request fields). */
function describeError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { name?: unknown; status?: unknown };
    const name = typeof e.name === "string" && /^[A-Za-z0-9_.$-]{1,64}$/.test(e.name) ? e.name : "Error";
    const status = typeof e.status === "number" && Number.isInteger(e.status) ? ` (status ${e.status})` : "";
    return `${name}${status}`;
  }
  return "Error";
}

function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s) out = out.split(s).join("[redacted]");
  }
  return out;
}

const isSubject = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value);

function identityOf(user: WorkosUser): ExternalIdentity {
  return {
    subject: user.id,
    email: typeof user.email === "string" && user.email.length > 0 ? user.email : null,
    emailVerified: user.emailVerified === true,
    displayName:
      [user.firstName, user.lastName]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .join(" ") || null,
  };
}

async function readCappedBody(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new UpstreamAuthError("discovery_invalid", "AuthKit metadata exceeds 256 KiB");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createWorkosUpstream(
  cfg: WorkosProviderConfig,
  deps: WorkosUpstreamDeps = {},
): UpstreamIdentityProvider {
  const clientId = cfg.clientId;
  const label = cfg.name;
  const subjectNamespace = `workos:${clientId}`;
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const loadSdk =
    deps.loadSdk ??
    (async (): Promise<WorkosSdkLike> => {
      const mod = await importOptional("@workos-inc/node", WORKOS_SDK_FEATURE, () => import("@workos-inc/node"));
      return new mod.WorkOS(cfg.apiKey, { clientId: cfg.clientId }) as unknown as WorkosSdkLike;
    });

  let sdkMemo: Promise<WorkosSdkLike> | null = null;
  function sdk(): Promise<WorkosSdkLike> {
    if (sdkMemo) return sdkMemo;
    const p: Promise<WorkosSdkLike> = Promise.resolve()
      .then(() => loadSdk())
      .catch((err: unknown) => {
        // Clear the memo so the next call retries (e.g. the package was installed meanwhile).
        if (sdkMemo === p) sdkMemo = null;
        const msg = err instanceof Error ? err.message : String(err);
        const wrapped = new UpstreamAuthError(
          "config_invalid",
          `could not load @workos-inc/node: ${redact(msg, [cfg.apiKey])}`,
        );
        // Kept so start() can refuse the boot with the install hint (the message carries no secret).
        if (err instanceof OptionalModuleMissingError) wrapped.cause = err;
        throw wrapped;
      });
    sdkMemo = p;
    return p;
  }

  const issuer = cfg.authkitDomain ? `https://${cfg.authkitDomain}` : null;
  let metaCache: { expiresAt: number; value?: Record<string, unknown>; error?: unknown } | null = null;
  let metaInflight: Promise<Record<string, unknown>> | null = null;

  async function fetchMetadata(iss: string): Promise<Record<string, unknown>> {
    const url = `${iss}/.well-known/oauth-authorization-server`;
    let res: Response;
    try {
      res = await doFetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
    } catch (err) {
      throw new UpstreamAuthError("unreachable", `AuthKit metadata fetch failed: ${describeError(err)}`);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new UpstreamAuthError("discovery_invalid", `AuthKit metadata returned status ${res.status}`);
    }
    let text: string;
    try {
      text = await readCappedBody(res, METADATA_MAX_BYTES);
    } catch (err) {
      if (err instanceof UpstreamAuthError) throw err;
      throw new UpstreamAuthError("unreachable", `AuthKit metadata read failed: ${describeError(err)}`);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new UpstreamAuthError("discovery_invalid", "AuthKit metadata is not JSON");
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new UpstreamAuthError("discovery_invalid", "AuthKit metadata is not a JSON object");
    }
    const rec = doc as Record<string, unknown>;
    if (rec.issuer !== iss) {
      throw new UpstreamAuthError("discovery_invalid", "AuthKit metadata issuer does not match the AuthKit domain");
    }
    return rec;
  }

  function metadata(): Promise<Record<string, unknown>> {
    if (!issuer) {
      return Promise.reject(new UpstreamAuthError("config_invalid", "AuthKit domain not configured"));
    }
    const t = now();
    if (metaCache && t < metaCache.expiresAt) {
      return metaCache.value ? Promise.resolve(metaCache.value) : Promise.reject(metaCache.error);
    }
    if (metaInflight) return metaInflight;
    const p = fetchMetadata(issuer).then(
      (value) => {
        if (metaInflight === p) metaCache = { expiresAt: now() + METADATA_SUCCESS_TTL_MS, value };
        return value;
      },
      (error: unknown) => {
        if (metaInflight === p) metaCache = { expiresAt: now() + METADATA_FAILURE_TTL_MS, error };
        throw error;
      },
    );
    metaInflight = p;
    const clear = () => {
      if (metaInflight === p) metaInflight = null;
    };
    p.then(clear, clear);
    return p;
  }

  /** One directory read. Any failure is "unreachable", so nobody is judged by an incomplete answer. */
  async function read<T>(what: string, call: (um: WorkosSdkLike["userManagement"]) => Promise<T>): Promise<T> {
    const client = await sdk();
    try {
      return await call(client.userManagement);
    } catch (err) {
      throw new UpstreamAuthError("unreachable", `WorkOS ${what} failed: ${describeError(err)}`);
    }
  }

  function directoryOf(organizationId: string): UpstreamDirectory {
    return {
      organizationId,
      joinRole: cfg.joinRole,
      isActive: (subject) =>
        read("membership check", async (um) => {
          const page = await um.listOrganizationMemberships({ organizationId, userId: subject, statuses: ["active"] });
          return (await page.autoPagination()).some((m) => m.userId === subject && m.status === "active");
        }),
      list: () =>
        read("member list", async (um) => {
          const page = await um.listOrganizationMemberships({ organizationId, statuses: ["active", "inactive"] });
          return (await page.autoPagination())
            .filter((m) => isSubject(m.userId))
            .map((m) => ({ subject: m.userId, active: m.status === "active" }));
        }),
      people: () =>
        read("user list", async (um) =>
          (await (await um.listUsers({ organizationId })).autoPagination()).filter((u) => isSubject(u?.id)).map(identityOf),
        ),
    };
  }

  return {
    kind: "workos",
    label,
    subjectNamespace,
    ...(cfg.organizationId !== null ? { directory: directoryOf(cfg.organizationId) } : {}),

    async start(log) {
      try {
        await sdk();
        log(`workos: signing in with ${label} (client ${clientId}).`);
      } catch (err) {
        // The optional package is not installed: no retry can help, so refuse the boot (exit 2 with
        // the install hint) rather than print a setup link that dead-ends on "could not reach WorkOS".
        if (err instanceof UpstreamAuthError && err.cause instanceof OptionalModuleMissingError) throw err.cause;
        log(`workos: ${err instanceof UpstreamAuthError ? err.message : describeError(err)}`);
      }
      if (issuer) {
        try {
          await metadata();
        } catch (err) {
          log(
            `workos: AuthKit metadata for /mcp OAuth unavailable (${
              err instanceof UpstreamAuthError ? err.reason : describeError(err)
            }); will retry.`,
          );
        }
      }
    },

    async authorizationUrl(input) {
      const client = await sdk();
      try {
        // nonce is deliberately not sent: AuthKit has no OIDC nonce; state + PKCE bind the flow.
        // Nor is switchAccount: AuthKit documents no way to ask for another account (max_age
        // re-authenticates the same person), so that takes ending its session (signOutUrl).
        return client.userManagement.getAuthorizationUrl({
          provider: "authkit",
          clientId,
          redirectUri: input.redirectUri,
          state: input.state,
          codeChallenge: input.codeChallenge,
          codeChallengeMethod: "S256",
          ...(input.loginHint ? { loginHint: input.loginHint } : {}),
        });
      } catch (err) {
        throw new UpstreamAuthError("config_invalid", `WorkOS authorization URL failed: ${describeError(err)}`);
      }
    },

    async completeSignIn(input): Promise<ExternalIdentity> {
      const client = await sdk();
      let res: Awaited<ReturnType<WorkosSdkLike["userManagement"]["authenticateWithCode"]>>;
      try {
        // No `session` option: DraftMesh never lets WorkOS seal a session.
        res = await client.userManagement.authenticateWithCode({
          clientId,
          code: input.code,
          codeVerifier: input.codeVerifier,
        });
      } catch (err) {
        throw new UpstreamAuthError("token_exchange_failed", `WorkOS code exchange failed: ${describeError(err)}`);
      }
      const user = res?.user;
      if (!isSubject(user?.id)) {
        throw new UpstreamAuthError("token_exchange_failed", "WorkOS code exchange returned no usable user id");
      }
      let sessionRef: string | undefined;
      try {
        const sid = decodeJwt(res.accessToken).sid;
        if (typeof sid === "string" && SESSION_ID_RE.test(sid)) sessionRef = sid;
      } catch {
        sessionRef = undefined;
      }

      const identity = identityOf(user);
      if (sessionRef !== undefined) identity.sessionRef = sessionRef;
      return identity;
    },

    async signOutUrl({ sessionRef, postLogoutRedirectUri, switchAccount }) {
      if (!sessionRef || !(cfg.endSessionOnLogout || switchAccount)) return null;
      try {
        const client = await sdk();
        return client.userManagement.getLogoutUrl({ sessionId: sessionRef, returnTo: postLogoutRedirectUri });
      } catch {
        return null;
      }
    },

    async mcpAuthorizationServer({ resourceUri }): Promise<McpAuthorizationServer | null> {
      if (!issuer) return null;
      return {
        issuer,
        jwksUri: `${issuer}/oauth2/jwks`,
        audience: resourceUri,
        subjectNamespace,
        metadata,
      };
    },

    async close() {
      sdkMemo = null;
      metaCache = null;
      metaInflight = null;
    },
  };
}
