// ---------------------------------------------------------------------------
// composeOssHost — the self-hosted DraftMesh server (Phase 2, p2-interfaces §9 + §11).
//
// Builds the OSS services (MetaStore, store registry, policy, doc access, gated workspace facts,
// auth provider, instance admin, MCP door, the front) and hands them to the ONE shared
// composition, `composeHost`, through its flat seams. Every required seam is wired here exactly as
// the §11 table lists it; every optional service (`documentDelete`, sharing, billing, …) is left
// unset, so its routes answer `feature_unavailable` / 404.
//
// Trust boundary: the front (front-listener.ts) wraps BOTH the HTTP listener and the WebSocket
// upgrade path. It strips client-sent identity headers and stamps the verified caller; doc-access
// and the policy decorator decide every document action. `authorize` is therefore allow-all here.
//
// Provider `none` is never reachable on a non-loopback bind: config.ts refuses that combination
// at load, and nothing here bypasses it.
//
// Must not import apps/daemon/src/cloud/** beyond the type-only `session-principal.ts`
// (everything else there is Postgres/WorkOS-bound).
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DocAccessContext, DocResult } from "@draftmesh/engine/docs/doc-store";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { createDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import { openMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { MemberRecord, MetaStore, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import type { AuthProvider, AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createNoneAuthProvider } from "@draftmesh/server/auth/providers/none";
import { createBuiltinAuthProvider } from "@draftmesh/server/auth/providers/builtin";
import type { DirectorySync } from "@draftmesh/server/auth/providers/directory-sync";
import type { ExternalAuthProvider, WorkosSdkLike } from "@draftmesh/server/auth/providers/external-types";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssCommit, OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import { sessionHeaderPrincipal } from "../cloud/session-principal.js";
import type { ConnectServiceDeps } from "../connect/service.js";
import { composeHost, type HostHandle } from "../host/compose-host.js";
import { createEventHub, type EventHub } from "../host/events.js";
import { mintToken } from "../host/token.js";
import { defaultDiagnosticLogDir } from "../obs/diagnostics-surface.js";
import type { CreateWorkspaceInput } from "../types.js";
import { createInMemoryWorkspaceFactsStore } from "../workspaces/facts-store.js";
import { createCliAuthorize, type CliAuthorizeHandle } from "./cli-authorize.js";
import { defaultStoreFor, isLoopbackHost } from "./config.js";
import { createDatastoreCatalog } from "./datastores.js";
import { createOssFront } from "./front-listener.js";
import { createInstanceAdmin } from "./instance-admin.js";
import { createInstanceRoutes } from "./instance-routes.js";
import { createMcpAuthorize, type McpAuthorizeHandle } from "./mcp-authorize.js";
import { createOssMcpOAuth } from "./mcp-oauth.js";
import { createOssMcpDoor } from "./mcp-door.js";
import { createOssMentionables } from "./mentionables.js";
import { createScimDirectory } from "./scim/directory.js";
import { createScimHandler, SCIM_PATH } from "./scim/http.js";
import { createSessionSockets } from "./session-sockets.js";
import { storeLoaders } from "./store-loaders.js";
import { createStoreRegistry } from "./store-url.js";
import { ConfigError, MCP_RESOURCE_PATH, type InstanceAdmin, type OssConfig, type OssFront, type OssMcpOAuth, type OssServerHandle, type StoreRegistry } from "./types.js";
import { isPackagedBuild, resolveWebDist } from "./web-dist.js";
import { gateWorkspaceFacts } from "./workspace-facts-gate.js";

export interface ComposeOssHostOptions {
  /** Operator-facing terminal output (the running line, the builtin setup link). */
  log(line: string): void;
  /** Provider none: the local owner's display name (default: the OS user name, else "Owner"). */
  ownerDisplayName?: string;
  /** The env `startOss` was given; store adapters read credentials only here. Default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Test seam for the oidc / workos upstreams (Phase 6): their HTTP fetch and the WorkOS SDK loader. */
  authDeps?: {
    fetch?: typeof fetch;
    loadWorkosSdk?: () => Promise<WorkosSdkLike>;
  };
}

export const TEMPORARY_STORE_WARNING =
  "Documents use the temporary store (temp:): they are kept in memory until the server stops.";

export const WEB_UI_NOT_BUILT = "Web UI not built — run: pnpm --filter @draftmesh/web build";

/** A packaged install whose web/ folder is gone (p7-interfaces §6). */
export const WEB_UI_MISSING_FROM_INSTALL = "Web UI files are missing from this install; reinstall draftmesh.";

/** The OS user name, else "Owner" — the provider-none local owner's display name. */
export function defaultOwnerDisplayName(): string {
  try {
    const name = os.userInfo().username.trim();
    return name !== "" ? name : "Owner";
  } catch {
    return "Owner";
  }
}

/** `host` as it appears in a URL authority: IPv6 literals bracketed. */
export function urlHost(host: string): string {
  const h = host.trim();
  if (h.startsWith("[")) return h;
  return h.includes(":") ? `[${h}]` : h;
}

/** The origin a bind address and port answer on, when no publicOrigin is configured. */
export function derivedOrigin(bind: string, port: number): string {
  return `http://${urlHost(bind)}:${port}`;
}

function resolveBundleDir(config: OssConfig, log: (line: string) => void): string | undefined {
  const dir = resolveWebDist({ configured: config.server.webDist });
  if (dir !== null) {
    if (config.server.webDist === null || existsSync(path.join(dir, "index.html"))) return dir;
    log(`Web UI not found at ${dir} (server.webDist has no index.html); serving the API only.`);
    return undefined;
  }
  log(isPackagedBuild() ? WEB_UI_MISSING_FROM_INSTALL : WEB_UI_NOT_BUILT);
  return undefined;
}

/** How often expired browser sessions are deleted from the MetaStore. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionSweep {
  /** The boot sweep; resolves (never rejects) once it has run. */
  readonly initial: Promise<void>;
  stop(): void;
}

/**
 * Delete expired sessions and app connections once now and then every `intervalMs` on an unref'd timer (it never keeps
 * the process alive). Every run is best effort: a failure is logged, never thrown, so neither boot
 * nor a later tick (even one racing `meta.close()`) can fail or crash the server.
 */
export function startSessionSweep(
  meta: MetaStore,
  opts: { intervalMs?: number; log(line: string): void; now?: () => number },
): SessionSweep {
  const now = opts.now ?? Date.now;
  let stopped = false;
  const run = async (): Promise<void> => {
    if (stopped) return;
    try {
      await meta.sessions.deleteExpired(now());
      await meta.oauthGrants.deleteExpired(now());
    } catch (err) {
      if (!stopped) opts.log(`Could not delete expired sessions and app connections: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const initial = run();
  const timer = setInterval(() => void run(), opts.intervalMs ?? SESSION_SWEEP_INTERVAL_MS);
  timer.unref();
  return {
    initial,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Best-effort close of everything composed so far; every step runs whatever the others do. */
async function closeAll(steps: ReadonlyArray<(() => unknown) | undefined>): Promise<void> {
  for (const step of steps) {
    if (step === undefined) continue;
    try {
      await step();
    } catch {
      // Shutdown keeps going: a later resource must still be released.
    }
  }
}

export async function composeOssHost(config: OssConfig, opts: ComposeOssHostOptions): Promise<OssServerHandle> {
  const log = opts.log;

  // Everything below is released in reverse if a later step (a bad store, a port in use) throws,
  // so a refused boot leaves nothing open behind it.
  let meta: MetaStore | undefined;
  let stores: StoreRegistry | undefined;
  let hub: EventHub | undefined;
  let access: OssDocAccess | undefined;
  let provider: AuthProvider | undefined;
  let host: HostHandle | undefined;
  let sweep: SessionSweep | undefined;
  let cliAuthorize: CliAuthorizeHandle | undefined;
  let directory: DirectorySync | undefined;
  let mcpAuthorize: McpAuthorizeHandle | undefined;
  /** One file.changed per path, plus a paths.changed when the set of listable paths moved. */
  const broadcastCommit = (ws: string, commit: OssCommit): void => {
    const events = hub;
    if (events === undefined) return;
    for (const p of commit.paths) {
      events.broadcast({ type: "workspace.file.changed", ws, path: p, versionId: commit.versionId });
    }
    if (commit.createdPaths.length > 0 || commit.deletedPaths.length > 0) {
      events.broadcast({ type: "workspace.paths.changed", ws });
    }
  };
  const releaseAll = (): Promise<void> =>
    closeAll([
      sweep !== undefined ? () => sweep!.stop() : undefined,
      directory !== undefined ? () => directory!.stop() : undefined,
      host !== undefined ? () => host!.close() : undefined,
      hub !== undefined ? () => hub!.close() : undefined,
      access !== undefined ? () => access!.close() : undefined,
      stores !== undefined ? () => stores!.close() : undefined,
      cliAuthorize !== undefined ? () => cliAuthorize!.close() : undefined,
      mcpAuthorize !== undefined ? () => mcpAuthorize!.close() : undefined,
      provider !== undefined ? () => provider!.close() : undefined,
      meta !== undefined ? () => meta!.close() : undefined,
    ]);

  try {
    // 1. MetaStore and the install id (the organization id every caller is stamped with).
    meta = await openMetaStore(config.meta.url, { baseDir: config.baseDir });
    const metaStore = meta;
    const installId = await metaStore.install.id();

    // 2. Stores: every configured store must be usable BEFORE we listen — parsed, then its adapter
    //    package loaded (no network, no open). A commit a store finds made outside DraftMesh (an edit
    //    on disk) reaches live clients exactly like one saved through the API.
    const registry = createStoreRegistry({
      baseDir: config.baseDir,
      installId,
      env: opts.env ?? process.env,
      log,
      loaders: storeLoaders(),
      onExternalCommit: (ws, notice) => broadcastCommit(ws, notice),
    });
    stores = registry;
    registry.assertAvailable(config.defaultStore, "(default store)");
    for (const ws of config.workspaces) registry.assertAvailable(ws.store, ws.name);
    for (const ws of config.workspaces) await registry.prepare(ws.store, ws.name);
    await registry.prepare(config.defaultStore, "(default store)");
    const configRows: WorkspaceRecord[] = [];
    for (const ws of config.workspaces) {
      configRows.push(
        await metaStore.workspaces.ensureByName({ name: ws.name, store: ws.store, source: "config", createdBy: null }),
      );
    }

    // 3. Policy. The install-level evaluator is role defaults only (workspace-less calls and the
    //    owner-only policy-file gate); each workspace's `draftmesh.policy.yml` is loaded per
    //    workspace, at its head, in doc-access.
    const policy = createPolicyEvaluator();

    // 4. Live events and doc access. A commit fans out one file.changed per path, plus a
    //    paths.changed when the set of listable paths moved.
    const events = createEventHub();
    hub = events;
    const onCommit = (ws: string, commit: OssCommit): void => broadcastCommit(ws, commit);
    // Named datastores (Settings → Storage), kept in the MetaStore's kv. A workspace created on one
    // gets its store derived exactly as config derives defaultStore from the implicit store.
    const datastores = createDatastoreCatalog({ meta: metaStore, log });
    const resolveDatastoreStore = async (id: string): Promise<string | null> => {
      const ds = await datastores.get(id);
      if (ds === null) return null;
      try {
        return defaultStoreFor(ds.store, config.baseDir);
      } catch {
        // Validated when it was added; a stored value that no longer parses is treated as gone
        // (never echoed: it may hold a credential).
        log(`Datastore "${ds.name}" (${ds.id}) has a store URL this server cannot read; it was skipped.`);
        return null;
      }
    };
    const docAccess = createOssDocAccess({
      meta: metaStore,
      installId,
      openBackend: (row) => registry.backendFor(row),
      describeStore: (s) => registry.describe(s),
      storageFact: (s) => registry.storageFact(s),
      defaultStore: config.defaultStore,
      resolveDatastoreStore,
      maxDocumentBytes: config.maxDocumentBytes,
      policy,
      onCommit,
    });
    access = docAccess;

    // 5. Workspace facts, every mutation behind `organize_workspace`.
    const facts = gateWorkspaceFacts(createInMemoryWorkspaceFactsStore(), docAccess.may);

    // 6. The public origin. With a fixed port it is known now; with port 0 only after listen
    //    (nothing asks before then: the front is reached only once the socket is listening).
    let boundPort: number | null = config.server.port !== 0 ? config.server.port : null;
    const publicOrigin = (): string => {
      if (config.server.publicOrigin !== null) return config.server.publicOrigin;
      if (boundPort === null) throw new Error("compose-oss-host: publicOrigin() asked before the server listened");
      return derivedOrigin(config.server.bind, boundPort);
    };
    /** Never throws: for surfaces that may be read before listen. */
    const publicOriginOrFallback = (): string => {
      try {
        return publicOrigin();
      } catch {
        return config.server.publicOrigin ?? "http://127.0.0.1";
      }
    };

    // 7. The auth provider. Revoking a session (sign-out) or every session of a member (disable)
    //    also closes the /v1/events sockets those sessions opened; provider none tags none.
    const providerKind = config.auth.provider;
    const sessionSockets = createSessionSockets();
    const ctx: AuthProviderContext = {
      meta: metaStore,
      publicOrigin,
      installId,
      log,
      onSessionRevoked: (sessionId) => {
        sessionSockets.closeSession(sessionId);
      },
    };
    // Assigned in step 8; nothing asks before the server listens.
    let admin: InstanceAdmin;
    let noneOwner: (() => Promise<MemberRecord>) | undefined;
    if (providerKind === "none") {
      const none = createNoneAuthProvider(ctx, { ownerDisplayName: opts.ownerDisplayName ?? defaultOwnerDisplayName() });
      noneOwner = () => none.owner();
      provider = none;
    } else if (providerKind === "builtin") {
      provider = createBuiltinAuthProvider(ctx, {
        trustedProxy: config.server.trustedProxy,
        allowRegistration: config.auth.allowRegistration,
      });
    } else if (providerKind === "oidc") {
      // Dynamic imports keep jose and the upstream code out of none/builtin boots.
      const cfg = config.auth.oidc;
      if (cfg === undefined) throw new ConfigError("auth.provider oidc needs an auth.oidc block (issuer and clientId).");
      const [{ createOidcUpstream }, { createExternalAuthProvider }] = await Promise.all([
        import("@draftmesh/server/auth/providers/oidc"),
        import("@draftmesh/server/auth/providers/external"),
      ]);
      provider = createExternalAuthProvider(
        ctx,
        createOidcUpstream(cfg, { ...(opts.authDeps?.fetch !== undefined ? { fetch: opts.authDeps.fetch } : {}) }),
        {
          requireVerifiedEmail: cfg.requireVerifiedEmail,
          trustedProxy: config.server.trustedProxy,
          allowRegistration: config.auth.allowRegistration,
        },
      );
    } else if (providerKind === "workos") {
      const cfg = config.auth.workos;
      if (cfg === undefined) throw new ConfigError("auth.provider workos needs an auth.workos block (clientId and apiKey).");
      const [{ createWorkosUpstream }, { createExternalAuthProvider }, { createDirectorySync }] = await Promise.all([
        import("@draftmesh/server/auth/providers/workos"),
        import("@draftmesh/server/auth/providers/external"),
        import("@draftmesh/server/auth/providers/directory-sync"),
      ]);
      const upstream = createWorkosUpstream(cfg, {
        ...(opts.authDeps?.loadWorkosSdk !== undefined ? { loadSdk: opts.authDeps.loadWorkosSdk } : {}),
        ...(opts.authDeps?.fetch !== undefined ? { fetch: opts.authDeps.fetch } : {}),
      });
      if (upstream.directory !== undefined) {
        directory = createDirectorySync({
          meta: metaStore,
          directory: upstream.directory,
          subjectNamespace: upstream.subjectNamespace,
          revokeCredentials: (memberId, at) => admin.revokeMemberCredentials(memberId, at),
          log,
        });
      }
      provider = createExternalAuthProvider(ctx, upstream, {
        requireVerifiedEmail: true,
        trustedProxy: config.server.trustedProxy,
        allowRegistration: config.auth.allowRegistration,
        ...(directory !== undefined ? { directory } : {}),
      });
    } else {
      throw new ConfigError(`Unknown auth.provider "${String(providerKind)}"; use none, builtin, oidc or workos.`);
    }
    const authProvider = provider;

    // 8. Instance admin, its routes, the MCP door, the internal bearer.
    admin = createInstanceAdmin({
      meta: metaStore,
      publicOrigin,
      providerKind,
      onMemberSessionsRevoked: (memberId) => {
        sessionSockets.closeMember(memberId);
      },
    });
    const mcp = createOssMcpDoor({ access: docAccess, installId, publicOrigin, policy });
    const internalToken = mintToken();
    // Browser-approval `draftmesh login`, under every provider (none: the local owner approves).
    const cli = createCliAuthorize({ meta: metaStore, admin, publicOrigin, log, trustedProxy: config.server.trustedProxy });
    cliAuthorize = cli;
    // /mcp OAuth + /.well-known/*: an external provider's identity provider is the authorization
    // server when it can be one; under builtin and none this server is its own.
    let mcpOAuth: OssMcpOAuth | null = null;
    if (authProvider.kind === "oidc" || authProvider.kind === "workos") {
      mcpOAuth = createOssMcpOAuth({
        meta: metaStore,
        upstream: (authProvider as ExternalAuthProvider).upstream,
        publicOrigin,
        log,
      });
    } else {
      mcpAuthorize = createMcpAuthorize({ meta: metaStore, publicOrigin, log });
      mcpOAuth = mcpAuthorize.oauth;
    }
    // A company's directory can send its people here over SCIM. Only under oidc: a WorkOS organization
    // is followed through its own API, and with builtin accounts there is no directory to speak of.
    const scimDirectory =
      providerKind === "oidc"
        ? createScimDirectory({
            meta: metaStore,
            revokeCredentials: (memberId, at) => admin.revokeMemberCredentials(memberId, at),
            log,
          })
        : undefined;
    const instanceRoutes = createInstanceRoutes({
      admin,
      meta: metaStore,
      providerKind,
      allowRegistration: config.auth.allowRegistration,
      mcp: { url: () => `${publicOrigin()}${MCP_RESOURCE_PATH}`, oauth: mcpOAuth },
      ...(scimDirectory !== undefined ? { directory: { url: () => `${publicOrigin()}${SCIM_PATH}`, scim: scimDirectory } } : {}),
      datastores: {
        catalog: datastores,
        registry,
        defaultStore: config.defaultStore,
        manageable: config.server.manageDatastores,
      },
    });

    // 9. composeHost, every §11 seam.
    const stateDir = path.join(config.baseDir, ".draftmesh", "state");
    mkdirSync(stateDir, { recursive: true });

    const assistantConnect: ConnectServiceDeps = {
      onDevice: false,
      // A getter: with port 0 the origin is known only after listen; the connect route reads it per request.
      get cloudOrigin(): string {
        return publicOriginOrFallback();
      },
      signedIn: async () => true,
      env: { home: "", platform: process.platform },
      detect: {
        readFile: async () => null,
        pathExists: async () => false,
        commandExists: async () => false,
      },
    };

    // Only a configured non-loopback public origin widens host.ts's Host/Origin gates; loopback
    // hosts and origins are always accepted there.
    const configured = config.server.publicOrigin;
    const publicHostname = configured !== null ? new URL(configured).hostname : null;
    const widen = configured !== null && publicHostname !== null && !isLoopbackHost(publicHostname);

    const workspaceDirectory = async (ctxIn: DocAccessContext): Promise<DocResult<WorkspaceSummary[]>> => {
      const listed = await docAccess.directory(ctxIn);
      if (!listed.ok) return listed;
      const kinds = await facts.getMany(listed.value.map((row) => row.ws));
      return { ok: true, value: listed.value.map((row) => ({ ...row, kind: kinds.get(row.ws)?.kind ?? null })) };
    };

    const createWorkspace = async (
      ctxIn: DocAccessContext,
      input: CreateWorkspaceInput,
    ): Promise<DocResult<WorkspaceSummary>> => {
      // Only the name (and the datastore id, a lookup key) reach doc-access: originPath is a retired
      // device-sync hint.
      const created = await docAccess.createWorkspace(ctxIn, {
        name: input.name,
        ...(input.datastore !== undefined ? { datastore: input.datastore } : {}),
      });
      if (!created.ok) return created;
      let row = created.value;
      // The workspace exists now: a facts refusal is logged and the created row still answered,
      // never a half-reported create.
      if (input.kind !== undefined) {
        try {
          await facts.setKind(row.ws, input.kind, ctxIn);
          row = { ...row, kind: input.kind };
        } catch (err) {
          log(`Workspace "${row.path}" was created, but its kind was not set: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      for (const parent of input.partOf ?? []) {
        try {
          await facts.link(row.ws, parent, ctxIn);
        } catch (err) {
          log(`Workspace "${row.path}" was created, but not linked under ${parent}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { ok: true, value: row };
    };

    let front: OssFront | undefined;
    host = await composeHost({
      bundleDir: resolveBundleDir(config, log),
      stateDir,
      maxDocumentBytes: config.maxDocumentBytes,
      repoRoot: stateDir,
      bind: config.server.bind,
      port: config.server.port,
      token: internalToken,
      allowedHosts: widen && publicHostname !== null ? [publicHostname] : [],
      allowedOrigins: widen && configured !== null ? [configured] : [],
      diagnostics: createDiagnosticLog({ dir: defaultDiagnosticLogDir(stateDir) }),
      acceptedWsPaths: ["/v1/events"],
      onWsConnection: (socket, req) => {
        events.addClient(socket);
        sessionSockets.track(socket, req);
        // A sign-out or disable between the front's upgrade check and `track` found no socket to
        // close: re-check the session now that the socket is tracked (a later revoke closes it).
        if (authProvider.browserSessions) {
          authProvider.authenticate(req).then(
            (still) => {
              if (still === null) socket.destroy();
            },
            () => socket.destroy(),
          );
        }
      },
      requestTimeoutMs: 60_000,
      wrapListener: (inner) => {
        front = createOssFront({
          inner,
          internalToken,
          provider: authProvider,
          ...(noneOwner !== undefined ? { localOwner: noneOwner } : {}),
          meta: metaStore,
          installId,
          publicOrigin,
          mcp,
          instanceRoutes,
          sessionSockets,
          cliAuthorize: cli,
          mcpOAuth,
          ...(mcpAuthorize !== undefined ? { oauthRoutes: mcpAuthorize.routes } : {}),
          ...(scimDirectory !== undefined ? { scim: createScimHandler({ directory: scimDirectory, publicOrigin }) } : {}),
        });
        return front.listener;
      },
      wrapUpgrade: (req, socket, next) => {
        if (front === undefined) {
          socket.destroy();
          return;
        }
        front.upgrade(req, socket, next);
      },

      docStores: docAccess.resolver,
      // Phase 4: delete/restore routes on (the policy decorator decides each call), and the
      // owner's draftmesh.policy.yml door.
      documentDelete: true,
      policyFile: docAccess.policyFile,
      // The pickers' roster: enabled members + agents (provider none: the local owner alone).
      mentionables: createOssMentionables({ access: docAccess, ...(noneOwner !== undefined ? { localOwner: noneOwner } : {}) }),
      workspaceDirectory,
      createWorkspace,
      workspaceFacts: facts,
      // Writes reach the map only through `PUT …/summary`, which resolves with docOp
      // `marker_comment` and so is gated by doc-access at resolve time.
      workspaceMap: createMemoryWorkspaceMapStore(),
      // Allow-all by design: the authority on this host is the front (who is calling) and
      // doc-access + the policy decorator (what they may do). See p2-interfaces §11.
      authorize: async (_input, handler) => ({ status: "ok", result: await handler() }),
      // Reads only the x-dm-principal-* headers the front stamped after stripping client copies.
      requestPrincipal: sessionHeaderPrincipal,
      assistantConnect,
    });
    boundPort = host.port;
    const hostHandle = host;

    // 10. Boot hooks that need the port (builtin prints its setup link now), and the expired-session
    //     sweep (once now, then hourly on an unref'd timer; a failure never refuses boot).
    await authProvider.start();
    // In the background: a slow identity provider must not hold up the boot.
    directory?.start();
    sweep = startSessionSweep(metaStore, { log });
    await sweep.initial;
    const origin = publicOrigin();
    log(`DraftMesh is running at ${origin}`);
    const notDurable = (store: string): boolean => {
      try {
        return registry.storageFact(store).durable === false;
      } catch {
        return false;
      }
    };
    for (const ws of config.workspaces) {
      let label: string;
      try {
        label = registry.storageFact(ws.store).label;
      } catch {
        label = "store";
      }
      log(`Workspace "${ws.name}": ${label}`);
    }
    if (config.workspaces.some((ws) => notDurable(ws.store)) || notDurable(config.defaultStore)) {
      log(TEMPORARY_STORE_WARNING);
    }

    // Warm the configured stores in the background, so a large folder's first scan does not land on
    // the first request. A failure here is only logged: the row lists as unavailable on its own.
    for (const row of configRows) {
      void registry.backendFor(row).catch((err: unknown) => {
        log(`Workspace "${row.name}" could not be opened yet: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    // 11. close(): idempotent; every step runs even if one before it fails.
    let closing: Promise<void> | null = null;
    const close = (): Promise<void> => {
      closing ??= releaseAll();
      return closing;
    };

    return {
      port: hostHandle.port,
      publicOrigin: origin,
      installId,
      internalToken,
      meta: metaStore,
      close,
    };
  } catch (err) {
    await releaseAll();
    throw err;
  }
}
