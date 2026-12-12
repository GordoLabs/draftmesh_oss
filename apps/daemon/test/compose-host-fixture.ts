// Stub service seams for booting `composeHost` without Postgres (#1407 Wave C).
// Shared by compose-host.test.ts and the cloud halves of cloud-host.test.ts,
// mcp-cloud-host.test.ts and connect-cloud-host.test.ts.
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as fsPromises from "node:fs/promises";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { createDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import type { ComposeHostOptions } from "../src/host/compose-host.js";
import type { ConnectServiceDeps } from "../src/connect/service.js";
import { createInMemoryWorkspaceFactsStore } from "../src/workspaces/facts-store.js";
import { sessionHeaderPrincipal } from "../src/cloud/session-principal.js";
import { defaultDiagnosticLogDir } from "../src/obs/diagnostics-surface.js";

export const STUB_CLOUD_ORIGIN = "https://app.example.com";

/** The off-device connect service compose-cloud-host.ts wires. */
export const STUB_CLOUD_CONNECT: ConnectServiceDeps = {
  onDevice: false,
  cloudOrigin: STUB_CLOUD_ORIGIN,
  signedIn: async () => true,
  env: { home: "", platform: "linux" },
  detect: {
    readFile: async () => null,
    pathExists: async () => false,
    commandExists: async () => false,
  },
};

/**
 * A complete `ComposeHostOptions` over a fresh temp `stateDir`: no workspaces,
 * an allow-all authorizer, the session-header principal, a diagnostic sink
 * under `stateDir/logs`, and pass-through `wrapListener`/`wrapUpgrade`.
 * `extra` replaces any field.
 */
export async function composeHostStubOptions(
  extra: Partial<ComposeHostOptions> = {}
): Promise<ComposeHostOptions> {
  const stateDir =
    extra.stateDir ?? (await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-compose-host-")));
  return {
    bundleDir: undefined,
    stateDir,
    maxDocumentBytes: 1024 * 1024,
    repoRoot: stateDir,
    bind: "127.0.0.1",
    port: 0,
    token: "compose-host-token-0123456789abcdef0123456789",
    allowedHosts: [],
    allowedOrigins: [],
    diagnostics: createDiagnosticLog({ dir: defaultDiagnosticLogDir(stateDir) }),
    acceptedWsPaths: ["/v1/events"],
    onWsConnection: (socket) => socket.destroy(),
    requestTimeoutMs: 60_000,
    wrapListener: (inner) => inner,
    wrapUpgrade: (_req, _socket, next) => next(),
    docStores: { resolve: async () => ({ ok: false, error: { code: "not_found" } }) },
    workspaceDirectory: async () => ({ ok: true, value: [] }),
    createWorkspace: async () => ({ ok: false, error: { code: "feature_unavailable" } }),
    workspaceFacts: createInMemoryWorkspaceFactsStore(),
    workspaceMap: createMemoryWorkspaceMapStore(),
    authorize: async (_input, handler) => ({ status: "ok", result: await handler() }),
    requestPrincipal: sessionHeaderPrincipal,
    assistantConnect: STUB_CLOUD_CONNECT,
    ...extra,
  };
}

/** The verified-session headers the cloud front listener would forward. */
export const STUB_SESSION_HEADERS = {
  "x-dm-principal-id": "user_compose_host",
  "x-dm-principal-org": "org_compose_host",
  "x-dm-principal-email": "person@example.com",
} as const;

/**
 * A request to a composed host through its real host gate: loopback Host, the
 * host's bearer token, same-origin fetch metadata, and the session headers.
 * node:http rather than fetch, because undici refuses to set Host.
 */
export function hostRequest(opts: {
  port: number;
  token?: string;
  method?: string;
  path: string;
  host?: string;
  body?: unknown;
  session?: boolean;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: {
          host: opts.host ?? `127.0.0.1:${opts.port}`,
          "sec-fetch-site": "same-origin",
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session === false ? {} : STUB_SESSION_HEADERS),
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
