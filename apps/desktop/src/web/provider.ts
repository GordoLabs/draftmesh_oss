// Sign-in for a Deployer server: DraftMesh's own providers, with invitations as the only way in, or
// the organization at WorkOS.
import type { AuthProvider, AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createBuiltinAuthProvider } from "@draftmesh/server/auth/providers/builtin";
import type { Auth } from "./config";

export interface Provider {
  provider: AuthProvider;
  /** Starts following the organization's people, where there is one. */
  follow(): void;
  close(): Promise<void>;
}

export async function createProvider(
  auth: Auth, ctx: AuthProviderContext, trustedProxy: boolean, revoke: (memberId: string, at: number) => Promise<void>,
): Promise<Provider> {
  if (auth.kind === "builtin") return only(createBuiltinAuthProvider(ctx, { trustedProxy }));
  const { createExternalAuthProvider } = await import("@draftmesh/server/auth/providers/external");
  if (auth.kind === "oidc") {
    const { createOidcUpstream } = await import("@draftmesh/server/auth/providers/oidc");
    return only(createExternalAuthProvider(ctx, createOidcUpstream(auth.config), { trustedProxy, requireVerifiedEmail: auth.config.requireVerifiedEmail }));
  }
  const [{ createWorkosUpstream }, { createDirectorySync }] = await Promise.all([
    import("@draftmesh/server/auth/providers/workos"), import("@draftmesh/server/auth/providers/directory-sync"),
  ]);
  const upstream = createWorkosUpstream(auth.config);
  const directory = upstream.directory && createDirectorySync({
    meta: ctx.meta, directory: upstream.directory, subjectNamespace: upstream.subjectNamespace, log: ctx.log,
    revokeCredentials: async (id, at) => void (await revoke(id, at)),
  });
  const provider = createExternalAuthProvider(ctx, upstream, { trustedProxy, requireVerifiedEmail: true, ...(directory ? { directory } : {}) });
  return {
    provider,
    follow: () => directory?.start(),
    async close() {
      await directory?.stop();
      await provider.close();
    },
  };
}

const only = (provider: AuthProvider): Provider => ({ provider, follow: () => undefined, close: () => provider.close() });
