// ---------------------------------------------------------------------------
// The hosted test host (#1407, hosted-only Phase 1 Wave D).
//
// `startHostedTestHost()` boots the ONE hosted composition (`composeHost`)
// with no Postgres and no Docker, replacing the deleted local-daemon helpers
// (`local-helpers.ts`'s `startLocalDaemonHost`, `helpers.ts`'s `startDaemon`):
//
//   - every workspace is a `BackendDocStore` over its own in-memory version
//     store (`createTestVersionBackend`, the git-free fixture whose contract
//     matches the Postgres backend the cloud host resolves);
//   - a no-op commit audit (writes serialise on the store's compare-and-set gate);
//   - an allow-all `authorize`;
//   - the cloud's own header principal (`sessionHeaderPrincipal`), fed by a
//     `wrapListener` that plays the cloud FRONT LISTENER: a request that
//     carries no `x-dm-principal-id` header gets the host's default principal
//     headers. Send `x-dm-principal-id: ""` (or `principal: null` on
//     `client`) for a request with no principal at all;
//   - in-memory workspace facts, map, directory and create seams;
//   - every optional service seam (`semantic`, `extraction`, …) passed
//     straight through from the options, so a suite
//     that used the local daemon's `overrides` swaps one-to-one.
//
// There is no folder, no registry and no discovery file: seed content with
// `seedDoc` (a raw commit on the workspace's `main` ref, bytes verbatim —
// successive seeds build history) and read raw bytes back with `readDoc`
// instead of touching a folder on disk.
// ---------------------------------------------------------------------------

import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeHost,
  type ComposeHostOptions,
  type HostHandle,
} from "@draftmesh/daemon/host/compose-host";
import type { CreateWorkspaceInput } from "@draftmesh/daemon/types";
import { createInMemoryWorkspaceFactsStore } from "@draftmesh/daemon/workspaces/facts-store";
import type { WorkspaceFactsStore } from "@draftmesh/daemon/workspaces/facts-store";
import { defaultDiagnosticLogDir } from "@draftmesh/daemon/obs/diagnostics-surface";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DocAccessContext, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { composeHostStubOptions } from "../../apps/daemon/test/compose-host-fixture.js";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

/** The ref BackendDocStore reads and writes. */
const MAIN_REF = "main";

/** A caller, as the cloud front listener would forward it. */
export interface HostedTestPrincipal {
  principalId: string;
  /** `null` forwards an EMPTY org header: a personal (org-less) session. */
  organizationId: string | null;
  email: string | null;
  displayName: string | null;
}

export const DEFAULT_HOSTED_PRINCIPAL: HostedTestPrincipal = {
  principalId: "user_hosted_test",
  organizationId: "org_hosted_test",
  email: "tester@example.com",
  displayName: "Hosted Tester",
};

/** The `x-dm-principal-*` headers for `p` (unset fields take the default's). */
export function principalHeaders(p: Partial<HostedTestPrincipal> = {}): Record<string, string> {
  const full = { ...DEFAULT_HOSTED_PRINCIPAL, ...p };
  return {
    "x-dm-principal-id": full.principalId,
    "x-dm-principal-org": full.organizationId ?? "",
    "x-dm-principal-email": full.email ?? "",
    "x-dm-principal-display": full.displayName ?? "",
  };
}

/**
 * Any `ComposeHostOptions` field replaces the helper's default — every
 * optional service seam passes straight through — plus `principal`, the
 * default caller.
 */
export type StartHostedTestHostOptions = Partial<ComposeHostOptions> & {
  /** The default caller, injected when a request names none. */
  principal?: Partial<HostedTestPrincipal>;
};

export interface HostedClientOverrides {
  /** `null` sends no bearer. */
  token?: string | null;
  /** `null` sends no Origin. */
  origin?: string | null;
  /** `null` sends an empty `x-dm-principal-id` (no principal at all). */
  principal?: Partial<HostedTestPrincipal> | null;
  headers?: Record<string, string>;
}

export type HostedClient = (
  method: string,
  path: string,
  /** A `Uint8Array` is sent as raw bytes; anything else as JSON. */
  body?: unknown,
  overrides?: HostedClientOverrides
) => Promise<Response>;

export interface HostedTestHost {
  /** `http://127.0.0.1:<port>` */
  base: string;
  port: number;
  /** The host bearer the front listener would present. */
  token: string;
  /** An Origin the host accepts (`allowedOrigins[0]`). */
  allowedOrigin: string;
  stateDir: string;
  /** `<stateDir>/audit`: the session audit JSONL. */
  auditDir: string;
  /** `<stateDir>/logs`: the diagnostic log. */
  logsDir: string;
  /** The default caller. */
  principal: HostedTestPrincipal;
  /** The `x-dm-principal-*` headers for `p` over this host's default. */
  principalHeaders: (p?: Partial<HostedTestPrincipal>) => Record<string, string>;
  /** fetch against `base` with bearer, Origin and principal headers. */
  client: HostedClient;
  /** The facts store the host serves (the default, or `opts.workspaceFacts`). */
  workspaceFacts: WorkspaceFactsStore;
  /** A new empty workspace; returns its id (a fresh ULID-shaped id unless `ws` is given). */
  createWorkspace: (name?: string, opts?: { ws?: string }) => Promise<string>;
  /** Commit `content` at `path` on the workspace's `main` ref, verbatim (no hosted save path). */
  seedDoc: (ws: string, path: string, content: string | Uint8Array) => Promise<{ versionId: string }>;
  /** The raw bytes at `path` on the `main` tip (markers included), as UTF-8; null when absent. */
  readDoc: (ws: string, path: string) => Promise<string | null>;
  /** The workspace's BackendDocStore, for store-level assertions. */
  docStore: (ws: string) => DocStore;
  /** The workspace's version backend. */
  backend: (ws: string) => VersionBackend;
  /** The composed host handle. */
  handle: HostHandle;
  /** Idempotent: closes the host and removes every temp dir. */
  close: () => Promise<void>;
}

interface HostedWorkspace {
  ws: string;
  name: string;
  backend: VersionBackend;
  store: DocStore;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A 26-char Crockford-base32 id, ULID-shaped, unique per call. */
function freshWorkspaceId(): string {
  const bytes = randomBytes(26);
  let out = "01";
  for (let i = 2; i < 26; i++) out += CROCKFORD[(bytes[i] ?? 0) % 32];
  return out;
}

function headerAbsent(v: string | string[] | undefined): boolean {
  return v === undefined;
}

export async function startHostedTestHost(
  opts: StartHostedTestHostOptions = {}
): Promise<HostedTestHost> {
  const { principal: principalOverride, ...composeOverrides } = opts;
  const principal: HostedTestPrincipal = { ...DEFAULT_HOSTED_PRINCIPAL, ...principalOverride };
  const tempDirs: string[] = [];
  const stateDir =
    composeOverrides.stateDir ?? (await mkdtemp(join(tmpdir(), "dm-hosted-state-")));
  if (composeOverrides.stateDir === undefined) tempDirs.push(stateDir);

  const maxDocumentBytes = composeOverrides.maxDocumentBytes ?? 5_000_000;
  const workspaces = new Map<string, HostedWorkspace>();
  const workspaceFacts = composeOverrides.workspaceFacts ?? createInMemoryWorkspaceFactsStore();

  const createHostedWorkspace = async (name: string, ws: string): Promise<HostedWorkspace> => {
    if (workspaces.has(ws)) throw new Error(`hosted test host: workspace ${ws} already exists`);
    const backend = createTestVersionBackend({ workspaceId: ws });
    const store = createBackendDocStore({
      backend,
      maxDocumentBytes,
      workspaceId: ws,
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: {
        name: principal.displayName ?? principal.principalId,
        email: `${principal.principalId}@draftmesh.internal`,
      },
    });
    const entry: HostedWorkspace = { ws, name, backend, store };
    workspaces.set(ws, entry);
    return entry;
  };

  const summaryOf = async (entry: HostedWorkspace): Promise<WorkspaceSummary> => {
    const facts = await workspaceFacts.get(entry.ws);
    return {
      ws: entry.ws,
      path: entry.name,
      state: "synced",
      syncEnabled: true,
      availability: "available",
      preexistingGitDetected: false,
      writesNotice:
        "Served from your cloud sync store. DraftMesh writes only the document versions and annotations you save.",
      access: "owner",
      kind: facts.kind,
      agentMemoryPolicy: null,
    };
  };

  const resolveEntry = (ws: string): HostedWorkspace => {
    const entry = workspaces.get(ws);
    if (entry === undefined) throw new Error(`hosted test host: no workspace ${ws}`);
    return entry;
  };

  const base = await composeHostStubOptions({
    stateDir,
    maxDocumentBytes,
    allowedOrigins: ["http://localhost:5173"],
    docStores: {
      resolve: async (ws: string): Promise<DocResult<DocStore>> => {
        const entry = workspaces.get(ws);
        return entry === undefined
          ? { ok: false, error: { code: "not_found" } }
          : { ok: true, value: entry.store };
      },
    },
    workspaceDirectory: async () => ({
      ok: true,
      value: await Promise.all([...workspaces.values()].map(summaryOf)),
    }),
    createWorkspace: async (ctx: DocAccessContext, input: CreateWorkspaceInput) => {
      const entry = await createHostedWorkspace(input.name, freshWorkspaceId());
      if (input.kind !== undefined) await workspaceFacts.setKind(entry.ws, input.kind, ctx);
      for (const parent of input.partOf ?? []) await workspaceFacts.link(entry.ws, parent, ctx);
      return { ok: true, value: await summaryOf(entry) };
    },
    workspaceFacts,
    ...composeOverrides,
  });

  // The cloud front listener's job, in miniature: a request with no
  // principal header gets the default caller's. Composed OUTSIDE any
  // caller-supplied wrapListener so a caller's wrapper sees the result.
  const callerWrap = base.wrapListener;
  const defaults = principalHeaders(principal);
  const wrapListener = (inner: http.RequestListener): http.RequestListener => {
    const wrapped = callerWrap(inner);
    return (req, res) => {
      if (headerAbsent(req.headers["x-dm-principal-id"])) {
        for (const [k, v] of Object.entries(defaults)) {
          if (headerAbsent(req.headers[k])) req.headers[k] = v;
        }
      }
      wrapped(req, res);
    };
  };

  const handle = await composeHost({ ...base, wrapListener });
  const baseUrl = `http://127.0.0.1:${handle.port}`;
  const allowedOrigin = base.allowedOrigins[0] ?? "http://localhost:5173";

  const client: HostedClient = (method, path, body, overrides) => {
    const headers: Record<string, string> = {};
    const tok = overrides !== undefined && "token" in overrides ? overrides.token : handle.token;
    if (tok) headers["authorization"] = `Bearer ${tok}`;
    const origin = overrides !== undefined && "origin" in overrides ? overrides.origin : allowedOrigin;
    if (origin) headers["origin"] = origin;
    if (overrides !== undefined && overrides.principal === null) {
      headers["x-dm-principal-id"] = "";
    } else {
      Object.assign(headers, principalHeaders({ ...principal, ...overrides?.principal }));
    }
    // A Uint8Array body goes out as raw bytes (default `application/zip`, the
    // one binary request-body door; override it with `headers`); anything
    // else is JSON, as before.
    const raw = body instanceof Uint8Array;
    if (body !== undefined) headers["content-type"] = raw ? "application/zip" : "application/json";
    Object.assign(headers, overrides?.headers);
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) } : {}),
    });
  };

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      await handle.close();
      for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    })();
    return closing;
  };

  return {
    base: baseUrl,
    port: handle.port,
    token: handle.token,
    allowedOrigin,
    stateDir,
    auditDir: join(stateDir, "audit"),
    logsDir: defaultDiagnosticLogDir(stateDir),
    principal,
    principalHeaders: (p) => principalHeaders({ ...principal, ...p }),
    client,
    workspaceFacts,
    createWorkspace: async (name = "Test workspace", wsOpts) =>
      (await createHostedWorkspace(name, wsOpts?.ws ?? freshWorkspaceId())).ws,
    seedDoc: async (ws, path, content) => {
      const entry = resolveEntry(ws);
      const versionId = await entry.backend.commit({
        ref: MAIN_REF,
        files: { [path]: content },
        message: `seed ${path}`,
        author: { name: "Seeder", email: "seed@example.com" },
      });
      return { versionId };
    },
    readDoc: async (ws, path) => {
      const entry = resolveEntry(ws);
      if ((await entry.backend.head(MAIN_REF)) === null) return null;
      const content = await readFileAt(entry.backend, MAIN_REF, path);
      if (content === null) return null;
      return typeof content === "string" ? content : Buffer.from(content).toString("utf8");
    },
    docStore: (ws) => resolveEntry(ws).store,
    backend: (ws) => resolveEntry(ws).backend,
    handle,
    close,
  };
}
