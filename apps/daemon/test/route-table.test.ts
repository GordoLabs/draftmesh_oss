import { describe, expect, it, vi } from "vitest";
import { classifyApiTokenRoute } from "../src/auth/local-agent-policy.js";
import { matchPath, matchRoute } from "../src/routes/match.js";
import { ROUTE_TABLE, dispatchRouteTable, wrongMethodBody } from "../src/routes/table.js";
import { errorEnvelope } from "../src/routes/respond.js";

const errorEnvelopeBody = (code: "not_found"): object => errorEnvelope(code).body;
import type { RouteCtx, RouteEntry } from "../src/routes/types.js";

const BASE = "http://127.0.0.1";

/** Deps with every switch an `enabled` entry exists behind turned on (#1648, Phase 4 policy file). */
const SWITCHES_ON = { documentDelete: true, policyFile: {} };

/** PR 6: the workspace collaboration routes (routes/ws-collab.ts), one sample each. */
const WS_COLLAB_SAMPLES: Readonly<Record<string, string>> = {
  "markers.query": "/v1/workspaces/ws1/markers",
  "mentionables.list": "/v1/workspaces/ws1/mentionables",
  "search.query": "/v1/workspaces/ws1/search",
  "map.read": "/v1/workspaces/ws1/map",
  "assets.root": "/v1/workspaces/ws1/assets",
  "assets.read": "/v1/workspaces/ws1/assets/img/a%201.png",
};

/**
 * PR 7: the export / import routes (routes/export-import.ts), one sample each.
 * `/export` is two routes on one path chosen by `?format=`, so each sample
 * carries the query that selects it.
 */
const EXPORT_IMPORT_SAMPLES: Readonly<Record<string, string>> = {
  "export.zip": "/v1/workspaces/ws%201/export?format=zip&versionId=v1",
  "import.zip": "/v1/workspaces/ws1/import",
  "export.skill": "/v1/workspaces/ws1/export?format=skill",
};

/**
 * PR 8: the document routes (routes/docs.ts). `/docs` is the list; every
 * other document route is one `/docs/{rest*}` entry per method, so each
 * sample is the operation `classifyApiTokenRoute` names for that method.
 */
const DOC_SAMPLES: Readonly<Record<string, string>> = {
  "docs.list": "/v1/workspaces/ws%201/docs",
  "docs.get": "/v1/workspaces/ws1/docs/a.md",
  "docs.post": "/v1/workspaces/ws1/docs/a.md/markers",
  "docs.put": "/v1/workspaces/ws1/docs/notes/a%20b.md",
  "docs.patch": "/v1/workspaces/ws1/docs/a.md/markers/m1",
  // Issue #1648: switched on with DRAFTMESH_DOCUMENT_DELETE (`enabled`).
  "docs.delete": "/v1/workspaces/ws1/docs/notes/a%20b.md?baseVersionId=v1",
};

/** The empty-workspace-id twin of a ws-collab sample or path pattern. */
const emptyId = (s: string): string => s.replace(/^\/v1\/workspaces\/(?:\{ws\}|ws1|ws%201)\//, "/v1/workspaces//");

const twinKeys = <V>(rec: Readonly<Record<string, V>>, key: (k: string) => string): Record<string, V> =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [key(k), v]));

/** One concrete URL per entry; a new entry without one fails the first test. */
const SAMPLES: Readonly<Record<string, string>> = {
  ...WS_COLLAB_SAMPLES,
  ...Object.fromEntries(Object.entries(WS_COLLAB_SAMPLES).map(([id, s]) => [`${id}.empty-id`, emptyId(s)])),
  ...EXPORT_IMPORT_SAMPLES,
  ...Object.fromEntries(Object.entries(EXPORT_IMPORT_SAMPLES).map(([id, s]) => [`${id}.empty-id`, emptyId(s)])),
  ...DOC_SAMPLES,
  ...Object.fromEntries(Object.entries(DOC_SAMPLES).map(([id, s]) => [`${id}.empty-id`, emptyId(s)])),
  // Issue #1648 (§4.3): no empty-id twin; switched on with the delete switch.
  "workspaces.deleted": "/v1/workspaces/ws%201/deleted",
  "auth.cli-token.revoke-self": "/v1/auth/cli-token",
  "api-tokens.list": "/v1/api-tokens",
  "api-tokens.create": "/v1/api-tokens",
  "api-tokens.revoke": "/v1/api-tokens/revoke",
  "connect.harnesses": "/v1/connect/harnesses",
  "diagnostics.events": "/v1/diagnostics/events",
  "diagnostics.health": "/v1/diagnostics/health",
  "diagnostics.records": "/v1/diagnostics/records",
  "diagnostics.profiles.list": "/v1/diagnostics/profiles",
  "diagnostics.profiles.read": "/v1/diagnostics/profiles/cpu%201.cpuprofile",
  "workspaces.list": "/v1/workspaces",
  "workspaces.create": "/v1/workspaces",
  "identity.read": "/v1/identity",
  "identity.write": "/v1/identity",
  "workspaces.item.patch": "/v1/workspaces/ws%201",
  "workspaces.rename": "/v1/workspaces/ws1/rename",
  "workspaces.rename.empty-id": "/v1/workspaces//rename",
  // Phase 4: switched on with the policy file seam; no empty-id twin.
  "workspaces.policy.get": "/v1/workspaces/ws%201/policy",
  "workspaces.policy.put": "/v1/workspaces/ws1/policy",
  "cloud.session": "/v1/cloud/session",
  "account.connectors.list": "/v1/account/connectors",
  "account.connectors.rename": "/v1/account/connectors/google%20drive",
  "account.connector-decide.read": "/v1/account/connector-decide",
  "account.connector-decide.write": "/v1/account/connector-decide",
  "account.ai-training.read": "/v1/account/ai-training",
  "account.ai-training.write": "/v1/account/ai-training",
};

/**
 * PR 6: each ws-collab block's own wrong-method answer once its service is
 * composed and the path routable. The workspace-grained reads answered
 * undrained.
 */
const WS_COLLAB_WRONG_METHOD: Readonly<Record<string, readonly [number, boolean]>> = {
  "/v1/workspaces/{ws}/markers": [405, false],
  "/v1/workspaces/{ws}/mentionables": [405, true],
  "/v1/workspaces/{ws}/search": [405, false],
  "/v1/workspaces/{ws}/map": [405, false],
  "/v1/workspaces/{ws}/assets": [405, false],
  "/v1/workspaces/{ws}/assets/{rest*}": [405, false],
  // PR 8: the list's and the read / write core's 405 are undrained (the
  // suffix block that owns a request answers its own; see below).
  "/v1/workspaces/{ws}/docs": [405, false],
  "/v1/workspaces/{ws}/docs/{rest*}": [405, false],
  // Issue #1648: the deleted list's own drained 405 (switch on; off, no entry).
  "/v1/workspaces/{ws}/deleted": [405, true],
};

/**
 * Today's wrong-method answer per path, as the inline http.ts blocks gave it
 * before PR 1 (status, and whether the body was drained first). The cloud
 * session probe is the one that answered its 405 without `req.resume()`.
 */
const WRONG_METHOD: Readonly<Record<string, readonly [number, boolean]>> = {
  ...WS_COLLAB_WRONG_METHOD,
  ...twinKeys(WS_COLLAB_WRONG_METHOD, emptyId),
  // The events block drained inside its method check; the
  // read blocks drained before it. Either way: a drained 405.
  "/v1/diagnostics/events": [405, true],
  "/v1/diagnostics/health": [405, true],
  "/v1/diagnostics/records": [405, true],
  "/v1/diagnostics/profiles": [405, true],
  "/v1/diagnostics/profiles/{name*}": [405, true],
  // DELETE was the only verb the inline block matched; every other method
  // fell through to the chain's final, undrained 404 envelope.
  "/v1/auth/cli-token": [404, false],
  // The rest of PR 2's and PR 3's paths: with the service composed and the
  // path routable, the block's own wrong-method answer.
  "/v1/connect/{rest*}": [405, true],
  "/v1/api-tokens": [405, true],
  "/v1/api-tokens/{rest*}": [405, true],
  "/v1/workspaces": [405, false],
  "/v1/identity": [405, false],
  "/v1/workspaces/{ws}": [405, false],
  "/v1/workspaces/{ws}/rename": [405, false],
  "/v1/workspaces//rename": [405, false],
  // Phase 4: the policy file door's drained 405 (seam composed; absent, no entry).
  "/v1/workspaces/{ws}/policy": [405, true],
  "/v1/cloud/session": [405, false],
  "/v1/account/connectors": [405, true],
  "/v1/account/connectors/{id*}": [405, true],
  "/v1/account/connector-decide": [405, true],
  "/v1/account/ai-training": [405, true],
};

/**
 * PR 7: the two `/export` routes share one path but not one wrong-method
 * answer — the zip block drained its 405, the bare block (the skill package
 * or the unknown-format 400) did not — so these are pinned per
 * entry. The import's 405 goes out through its draining responder (pinned
 * below).
 */
const EXPORT_IMPORT_WRONG_METHOD: Readonly<Record<string, readonly [number, boolean]>> = {
  "export.zip": [405, true],
  "import.zip": [405, true],
  "export.skill": [405, false],
};
const WRONG_METHOD_BY_ID: Readonly<Record<string, readonly [number, boolean]>> = {
  ...EXPORT_IMPORT_WRONG_METHOD,
  ...twinKeys(EXPORT_IMPORT_WRONG_METHOD, (id) => `${id}.empty-id`),
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

function sampleFor(entry: RouteEntry): string {
  const sample = SAMPLES[entry.id];
  if (sample === undefined) throw new Error(`no sample URL for route ${entry.id}`);
  return sample;
}

function fakeCtx(method: string, pathname: string, deps: object = {}): {
  ctx: RouteCtx;
  respond: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
} {
  const respond = vi.fn();
  const resume = vi.fn();
  // A sample may carry its selecting query (the `/export` routes); the
  // pathname is everything before it, compared raw.
  const q = pathname.indexOf("?");
  const ctx = {
    req: { resume, on: vi.fn(), headers: {} },
    res: {},
    method,
    pathname: q === -1 ? pathname : pathname.slice(0, q),
    parsedUrl: new URL(pathname, BASE),
    deps,
    callerCtx: {},
    requestId: "req",
    isResponded: () => false,
    respond,
    respondRaw: vi.fn(),
    respondDocResult: vi.fn(),
    logServerError: vi.fn(),
    callerPrincipal: vi.fn(),
    routeTemplate: "-",
    identityFields: () => undefined,
    listener: { beaconLimiter: { check: vi.fn(async () => ({ allowed: true })) }, importActive: false },
    t0: 0,
    wsId: null,
    markResponded: vi.fn(),
    appendRequestRecord: vi.fn(),
    isRecorded: () => false,
    isServerErrorLogged: () => false,
  } as unknown as RouteCtx;
  return { ctx, respond, resume };
}

describe("route table", () => {
  it("has a sample URL for every entry", () => {
    for (const entry of ROUTE_TABLE) expect(SAMPLES[entry.id], entry.id).toBeDefined();
    expect(new Set(ROUTE_TABLE.map((e) => e.id)).size).toBe(ROUTE_TABLE.length);
  });

  it("declares a unique order for every entry, and is sorted by it", () => {
    const orders = ROUTE_TABLE.map((e) => e.order);
    expect(new Set(orders).size).toBe(orders.length);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  });

  it.each(ROUTE_TABLE.map((e) => [e.id, e] as const))(
    "%s: its sample matches it and no earlier entry",
    (_id, entry) => {
      const sample = new URL(sampleFor(entry), BASE);
      expect(matchPath(entry, sample.pathname)).not.toBeNull();
      for (const earlier of ROUTE_TABLE) {
        if (earlier.order >= entry.order) continue;
        // An earlier entry declaring the SAME path is the same block (another
        // method on it), not a shadowing route.
        if (earlier.path === entry.path) continue;
        const shadows =
          matchPath(earlier, sample.pathname) !== null &&
          (earlier.query === undefined || earlier.query(sample.searchParams));
        expect(shadows, `${earlier.id} shadows ${entry.id}`).toBe(false);
      }
      // A switched entry (#1648) is asked with its switch on.
      const match = matchRoute(ROUTE_TABLE, entry.method, sample.pathname, sample.searchParams, () => true);
      expect(match.kind).toBe("handler");
      if (match.kind === "handler") expect(match.entry).toBe(entry);
    }
  );

  it.each(ROUTE_TABLE.map((e) => [e.id, e] as const))(
    "%s: tokenClass equals classifyApiTokenRoute",
    (_id, entry) => {
      // The classifier is asked with the switches the entry exists behind.
      const decision = classifyApiTokenRoute(entry.method, new URL(sampleFor(entry), BASE), {
        documentDelete: entry.enabled !== undefined,
      });
      expect(decision.routeClass).toBe(entry.tokenClass);
    }
  );

  it("gives every entry on one path the same wrong-method answer (per route on `/export`), and it is today's", () => {
    for (const entry of ROUTE_TABLE) {
      const expected = WRONG_METHOD_BY_ID[entry.id] ?? WRONG_METHOD[entry.path];
      expect(expected, `no pinned wrong-method answer for ${entry.path}`).toBeDefined();
      expect([entry.wrongMethod, entry.wrongMethodDrains], entry.id).toEqual(expected);
    }
  });

  it.each(ROUTE_TABLE.filter((e) => e.wrongMethodToHandler !== true).map((e) => [e.id, e] as const))(
    "%s: an undeclared method gets the declared wrong-method answer",
    (_id, entry) => {
      const declared = new Set(ROUTE_TABLE.filter((e) => e.path === entry.path).map((e) => e.method as string));
      const sample = sampleFor(entry);
      for (const method of METHODS) {
        if (declared.has(method)) continue;
        // A switched entry exists only with its switch on.
        const { ctx, respond, resume } = fakeCtx(method, sample, entry.enabled !== undefined ? SWITCHES_ON : {});
        expect(dispatchRouteTable(ctx)).toBe(true);
        expect(respond).toHaveBeenCalledTimes(1);
        expect(respond).toHaveBeenCalledWith(entry.wrongMethod, wrongMethodBody(entry.wrongMethod));
        expect(resume).toHaveBeenCalledTimes(entry.wrongMethodDrains ? 1 : 0);
      }
    }
  );

  /**
   * The blocks that answered BEFORE reading the method. With no service
   * composed (the fake's empty `deps`) every method, declared or not, gets
   * the block's 501 — and the workspace item and rename blocks, which have
   * no service gate, answer a wrong method with their own undrained 405.
   */
  const WS_COLLAB_BEFORE_METHOD: Readonly<Record<string, readonly [number, unknown, boolean]>> = {
    // PR 6: the service-gated blocks answer their drained 501; the rest
    // answer their own undrained 405.
    "/v1/workspaces/{ws}/markers": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/mentionables": [501, "feature_unavailable", true],
    "/v1/workspaces/{ws}/search": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/map": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/assets": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/assets/{rest*}": [405, "method_not_allowed", false],
    // PR 8: the list, the core and the marker blocks the samples reach
    // answer an undeclared method with their own undrained 405.
    "/v1/workspaces/{ws}/docs": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/docs/{rest*}": [405, "method_not_allowed", false],
  };

  const BEFORE_METHOD: Readonly<Record<string, readonly [number, unknown, boolean]>> = {
    // Issue #1648: the deleted list, switch on, answers a wrong method with its drained 405.
    "/v1/workspaces/{ws}/deleted": [405, "method_not_allowed", true],
    // Issue #1709 phase 2: the self-serve deletion request, switch on, answers
    // a wrong method with its drained 405, before it looks at the caller or
    // asks for its service.
    "/v1/workspaces/{ws}/deletion": [405, "method_not_allowed", true],
    "/v1/account/deletion": [405, "method_not_allowed", true],
    "/v1/admin/deletion": [405, "method_not_allowed", true],
    ...WS_COLLAB_BEFORE_METHOD,
    ...twinKeys(WS_COLLAB_BEFORE_METHOD, emptyId),
    "/v1/admin": [501, "feature_unavailable", true],
    "/v1/admin/{rest*}": [501, "feature_unavailable", true],
    "/v1/admin/security/bulk-readers/{credentialId}": [501, "feature_unavailable", true],
    // Issue #1609: no console composed is the listener's undrained final 404,
    // exactly as a path no route owns.
    "/v1/account/security/signals/{id}/status": [404, "not_found", false],
    "/v1/account/security/signals": [404, "not_found", false],
    "/v1/org-requests": [501, "feature_unavailable", true],
    "/v1/org-requests/{rest*}": [501, "feature_unavailable", true],
    "/v1/billing": [501, "feature_unavailable", true],
    "/v1/billing/{rest*}": [501, "feature_unavailable", true],
    "/v1/connect/{rest*}": [501, "feature_unavailable", true],
    "/v1/api-tokens": [501, "feature_unavailable", true],
    "/v1/api-tokens/{rest*}": [501, "feature_unavailable", true],
    "/v1/groups": [501, "feature_unavailable", true],
    "/v1/groups/{rest*}": [501, "feature_unavailable", true],
    "/v1/workspaces/{ws}": [405, "method_not_allowed", false],
    "/v1/workspaces/{ws}/rename": [405, "method_not_allowed", false],
    "/v1/workspaces//rename": [405, "method_not_allowed", false],
  };

  /** PR 7: per entry, as for the wrong-method answer: the two `/export` routes differ. */
  const EXPORT_BEFORE_METHOD: Readonly<Record<string, readonly [number, unknown, boolean]>> = {
    "export.zip": [405, "method_not_allowed", true],
    "export.skill": [405, "method_not_allowed", false],
  };
  const BEFORE_METHOD_BY_ID: Readonly<Record<string, readonly [number, unknown, boolean]>> = {
    ...EXPORT_BEFORE_METHOD,
    ...twinKeys(EXPORT_BEFORE_METHOD, (id) => `${id}.empty-id`),
  };

  // The import answers through its draining responder: pinned on its own below.
  const RAW_WRONG_METHOD = new Set(["import.zip", "import.zip.empty-id"]);

  it.each(ROUTE_TABLE.filter((e) => e.wrongMethodToHandler === true && !RAW_WRONG_METHOD.has(e.id)).map((e) => [e.id, e] as const))(
    "%s: an undeclared method runs the block, which answers before the method",
    (_id, entry) => {
      const expected = BEFORE_METHOD_BY_ID[entry.id] ?? BEFORE_METHOD[entry.path];
      expect(expected, `no pinned before-method answer for ${entry.path}`).toBeDefined();
      const [status, code, drains] = expected!;
      const declared = new Set(ROUTE_TABLE.filter((e) => e.path === entry.path).map((e) => e.method as string));
      const sample = sampleFor(entry);
      for (const method of METHODS) {
        if (declared.has(method)) continue;
        // A switched entry (#1648) exists only with its switch on.
        const { ctx, respond, resume } = fakeCtx(method, sample, entry.enabled !== undefined ? SWITCHES_ON : {});
        expect(dispatchRouteTable(ctx)).toBe(true);
        expect(respond, `${method} ${sample}`).toHaveBeenCalledTimes(1);
        expect(respond.mock.calls[0]![0], `${method} ${sample}`).toBe(status);
        const body = respond.mock.calls[0]![1] as { code?: string; error?: string };
        expect(body.code ?? body.error, `${method} ${sample}`).toBe(code);
        expect(resume, `${method} ${sample}`).toHaveBeenCalledTimes(drains ? 1 : 0);
      }
    }
  );

  it("answers the diagnostics routes' drained 501 when their seam is not composed", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["GET", "/v1/diagnostics/health"],
      ["GET", "/v1/diagnostics/records"],
      ["GET", "/v1/diagnostics/profiles"],
      ["GET", "/v1/diagnostics/profiles/a.cpuprofile"],
    ];
    for (const [method, path] of cases) {
      const { ctx, respond, resume } = fakeCtx(method, path);
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
      expect(respond, `${method} ${path}`).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(501);
      expect((respond.mock.calls[0]![1] as { code: string }).code).toBe("feature_unavailable");
      expect(resume, `${method} ${path}`).toHaveBeenCalledTimes(1);
    }
  });

  it("throttles the beacon sink through the listener's one limiter, before reading the body", async () => {
    const check = vi.fn(async () => ({ allowed: false, retryAfterMs: 2500 }));
    const { ctx, respond, resume } = fakeCtx("POST", "/v1/diagnostics/events");
    Object.assign(ctx, { listener: { beaconLimiter: { check } }, identityFields: () => ({ tenant_id: "t", principal_id: "p" }) });
    expect(dispatchRouteTable(ctx)).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(check).toHaveBeenCalledWith({ tenant_id: "t", principal_id: "p" });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]![0]).toBe(429);
    expect((respond.mock.calls[0]![1] as { code: string }).code).toBe("rate_limited");
    expect(respond.mock.calls[0]![2]).toEqual({ "Retry-After": "3" });
  });

  it("answers an undecodable workspace id with the chain's undrained 400, whatever the method", () => {
    // PR 6: every ws-collab block too — the 400 comes before any service's 501.
    const wsCollab = [
      "markers", "mentionables", "search", "map", "assets", "assets/a.png",
      // PR 7: the export and import blocks, every format.
      "export", "export?format=zip", "export?format=skill", "import",
      // PR 8: the document routes, list, core and suffix alike.
      "docs", "docs/", "docs/a.md", "docs/a.md/history", "docs/a.md/markers/m1", "docs/a.md/agents",
    ].map((suffix) => `/v1/workspaces/%E0%A4%A/${suffix}`);
    for (const path of ["/v1/workspaces/%E0%A4%A", "/v1/workspaces/%E0%A4%A/rename", ...wsCollab]) {
      for (const method of METHODS) {
        const { ctx, respond, resume } = fakeCtx(method, path);
        expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
        expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(400);
        expect((respond.mock.calls[0]![1] as { code: string }).code).toBe("bad_request");
        expect(resume).not.toHaveBeenCalled();
      }
    }
  });

  it("lets the connect block answer its own 405 / 501 once composed", () => {
    const deps = { assistantConnect: {} };
    const cases: ReadonlyArray<readonly [string, string, number, string]> = [
      ["POST", "/v1/connect/harnesses", 405, "method_not_allowed"],
      // Any path under /v1/connect/ but the catalog is the 501, whatever the method.
      ["GET", "/v1/connect/claude-code", 501, "feature_unavailable"],
      ["POST", "/v1/connect/", 501, "feature_unavailable"],
      ["GET", "/v1/connect/harnesses/", 501, "feature_unavailable"],
    ];
    for (const [method, path, status, code] of cases) {
      const { ctx, respond, resume } = fakeCtx(method, path, deps);
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
      expect(respond, `${method} ${path}`).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(status);
      const body = respond.mock.calls[0]![1] as { code?: string; error?: string };
      expect(body.code ?? body.error, `${method} ${path}`).toBe(code);
      expect(resume, `${method} ${path}`).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps the CLI token's self-revoke ahead of the API tokens", () => {
    const cli = ROUTE_TABLE.find((e) => e.id === "auth.cli-token.revoke-self")!;
    for (const entry of ROUTE_TABLE.filter((e) => e.path.startsWith("/v1/api-tokens"))) {
      expect(cli.order).toBeLessThan(entry.order);
    }
  });

  it("leaves the chain the paths the moved blocks never owned", () => {
    const none = (method: string, path: string): void => {
      const { ctx, respond } = fakeCtx(method, path);
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(false);
      expect(respond).not.toHaveBeenCalled();
    };
    // Exact-path blocks: a sub-path or a trailing slash was the chain's 404.
    none("GET", "/v1/workspaces/");
    none("GET", "/v1/identity/");
    none("GET", "/v1/auth/cli-token/");
    none("POST", "/v1/auth");
    // PR 7's export and import paths are exact.
    none("POST", "/v1/workspaces/ws1/rename/x");
    none("GET", "/v1/workspaces/ws1/export/");
    none("GET", "/v1/workspaces/ws1/exportx");
    none("GET", "/v1/workspaces/ws1/export/x");
    none("POST", "/v1/workspaces/ws1/import/");
    none("POST", "/v1/workspaces/ws1/importx");
    none("GET", "/v1/workspaces/a/b/export");
    none("GET", "/v1/workspaces/ws1//export");
    none("GET", "/v1/workspaces///export");
    none("POST", "/v1/workspaces///import");
    // PR 6: the ws-collab exact paths stay exact.
    none("GET", "/v1/workspaces/ws1/markers/");
    none("GET", "/v1/workspaces/ws1/mentionables/");
    none("POST", "/v1/workspaces/ws1/search/x");
    none("GET", "/v1/workspaces/ws1/map/");
    none("GET", "/v1/workspaces/ws1/assetsx");
    // The suffix is everything after the FIRST slash past the id.
    none("GET", "/v1/workspaces///map");
    none("GET", "/v1/workspaces/ws1//map");
    none("GET", "/v1/workspaces/a/b/map");
    // PR 8: `/docs` and `/docs/…` only; `/docsx` and a misplaced `/docs`
    // stay the chain's 404 (its 400 when `{ws}` does not decode).
    none("GET", "/v1/workspaces/ws1/docsx");
    none("PUT", "/v1/workspaces/ws1/docsx/a.md");
    none("GET", "/v1/workspaces/ws1//docs/a.md");
    none("GET", "/v1/workspaces/a/b/docs");
    none("GET", "/v1/workspaces///docs");
    none("GET", "/v1/workspaces//docsx");
    none("GET", "/v1/workspaces/%E0%A4%A/docsx");
    // Near misses on the prefix families.
    none("GET", "/v1/api-tokensx");
    none("GET", "/v1/personal-agentsx");
    none("GET", "/v1/agentsx");
    none("GET", "/v1/agent-inbox/wait");
    none("POST", "/v1/agent-sessions");
    // `/v1/connect` without the slash was never the connect block's.
    none("GET", "/v1/connect");
    none("GET", "/v1/connectx");
    none("GET", "/v1/workspaces/x/admin");
    // PR 5: exact paths stay exact; only the profile item is a prefix.
    none("GET", "/doc-frame");
    none("GET", "/doc-framex");
    none("GET", "/v1/doc-frame/tok");
    none("POST", "/v1/mcp/");
    none("POST", "/mcp");
    none("GET", "/v1/diagnostics");
    none("GET", "/v1/diagnostics/");
    none("GET", "/v1/diagnostics/health/");
    none("GET", "/v1/diagnostics/records/x");
    none("POST", "/v1/diagnostics/eventsx");
    none("GET", "/v1/diagnostics/profilesx");
    none("POST", "/v1/ops/simulated-failure");
  });

  // The admin console, billing, organization requests, groups, support
  // reports, ui-events, legal acceptance, the getting-started checklist, the
  // security console, the Ops console, the operator signals reports, account
  // deletion, sharing, guest links, takedowns, purge and notification delivery
  // left the product: their paths are unknown routes (no
  // entry owns them, so the listener answers its final 404), never a 501.
  it("owns none of the removed admin, billing, organization and deletion paths, for any method", () => {
    const removed = [
      "/v1/admin", "/v1/admin/", "/v1/admin/audit/export", "/v1/admin/members/role", "/v1/admin/deletion",
      "/v1/admin/security/cases", "/v1/admin/security/bulk-readers/c1",
      "/v1/billing", "/v1/billing/status", "/v1/billing/checkout-session",
      "/v1/org-requests", "/v1/org-requests/mine",
      "/v1/groups", "/v1/groups/g1/members",
      "/v1/support-reports", "/v1/ui-events",
      "/v1/account/legal-acceptance", "/v1/account/getting-started", "/v1/account/getting-started/admin-reviewed",
      "/v1/account/security/signals", "/v1/account/security/signals/s1/status",
      "/v1/account/deletion", "/v1/workspaces/ws1/deletion",
      "/v1/ops/console/settings", "/v1/ops/console/state",
      "/v1/diagnostics/personal-tenant-signals", "/v1/diagnostics/security-signals",
      "/v1/operator/deletions", "/v1/operator/deletions/preview", "/v1/operator/deletions/01JREQVEST0000000000000001/run",
      // Sharing, guest links, access requests, takedowns, purge, notification
      // endpoints and the setup-email preference left the product too.
      "/v1/shared-with-me", "/v1/access-requests",
      "/v1/workspaces/ws1/shares", "/v1/workspaces/ws1/shares/g1",
      "/v1/workspaces/ws1/guest-links", "/v1/workspaces/ws1/guest-links/preview", "/v1/workspaces/ws1/guest-links/gl1",
      "/v1/workspaces/ws1/access-requests", "/v1/workspaces/ws1/access-requests/ar1",
      "/v1/workspaces//shares", "/v1/workspaces//guest-links/gl1",
      "/v1/workspaces/ws1/takedowns", "/v1/workspaces/ws1/purge",
      "/v1/operator", "/v1/operator/takedowns", "/v1/operator/takedowns/locate",
      "/v1/operator/takedowns/01JTKDWNCASE00000000000001/restore",
      "/v1/notification-endpoints", "/v1/notification-endpoints/ne1/deliveries",
      "/v1/account/onboarding-tips",
      // Agents (A2A, webhooks, subscriptions, tasks), personal agents, memory,
      // workspace links and relations, link requests and HTML frames left too.
      "/v1/agents", "/v1/agents/a1", "/v1/agents/a1/webhook", "/v1/agents/a1/subscriptions/s1", "/v1/agents/a1/a2a/refresh-card",
      "/v1/personal-agents", "/v1/personal-agents/pa1/reach", "/v1/personal-agents/pa1/revoke",
      "/v1/workspaces/ws1/memory", "/v1/workspaces/ws1/memory/decide", "/v1/workspaces//memory",
      "/v1/workspaces/ws1/link-requests", "/v1/workspaces/ws1/link-requests/lr1",
      "/v1/workspaces/ws1/related/ws2", "/v1/workspaces/ws1/links/ws2", "/v1/workspaces//links/ws2",
      "/v1/workspaces/ws1/doc-frame-token",
      "/doc-frame/tok", "/doc-frame/", "/v1/mcp",
    ];
    for (const path of removed) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        expect(matchRoute(ROUTE_TABLE, method, path, new URLSearchParams(), () => true).kind, `${method} ${path}`).toBe("none");
      }
    }
  });

  it("routes every sub-path of the prefix families to the one block, as startsWith did", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["GET", "/v1/api-tokens/", "api-tokens.revoke"],
      ["DELETE", "/v1/api-tokens/a/b", "api-tokens.revoke"],
      ["POST", "/v1/connect/a/b", "connect.harnesses"],
      ["GET", "/v1/diagnostics/profiles/", "diagnostics.profiles.read"],
      ["GET", "/v1/diagnostics/profiles/a/b", "diagnostics.profiles.read"],
      ["DELETE", "/v1/diagnostics/profiles/a", "diagnostics.profiles.read"],
      // PR 6: the ws-collab prefix blocks (`afterWs.startsWith(… + "/")`).
      ["GET", "/v1/workspaces/ws1/assets/", "assets.read"],
      ["GET", "/v1/workspaces/ws1/assets/a/b%2Fc.png", "assets.read"],
      ["GET", "/v1/workspaces//assets/a.png", "assets.read.empty-id"],
    ];
    for (const [method, path, owner] of cases) {
      const match = matchRoute(ROUTE_TABLE, method, path, new URLSearchParams());
      expect(match.kind, `${method} ${path}`).not.toBe("none");
      if (match.kind !== "none") expect(match.entry.handler).toBe(ROUTE_TABLE.find((e) => e.id === owner)!.handler);
    }
  });

  it("lets each ws-collab block answer its own 400 / 404 / 405 once composed, with its own drain", () => {
    const deps = {};
    const W = "/v1/workspaces/ws1";
    const cases: ReadonlyArray<readonly [string, string, number, string, boolean, Record<string, string>?]> = [
      // The mentionables block has no service to compose: every verb is its drained 501.
      ["POST", `${W}/mentionables`, 501, "feature_unavailable", true],
      ["POST", `${W}/markers`, 405, "method_not_allowed", false],
      ["GET", `${W}/search`, 405, "method_not_allowed", false],
      ["POST", `${W}/map`, 405, "method_not_allowed", false],
      ["POST", `${W}/assets`, 405, "method_not_allowed", false],
      ["POST", `${W}/assets/a.png`, 405, "method_not_allowed", false],
      // The bare `/assets` and `/assets/` are the block's drained 404.
      ["GET", `${W}/assets`, 404, "not_found", true],
      ["GET", `${W}/assets/`, 404, "not_found", true],
      ["GET", `${W}/assets/%E0%A4%A.png`, 400, "bad_request", true],
      // The empty-id twins run the same blocks.
      ["POST", "/v1/workspaces//markers", 405, "method_not_allowed", false],
    ];
    for (const [method, path, status, code, drains, headers] of cases) {
      const { ctx, respond, resume } = fakeCtx(method, path, deps);
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
      expect(respond, `${method} ${path}`).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(status);
      const body = respond.mock.calls[0]![1] as { code?: string; error?: string };
      expect(body.code ?? body.error, `${method} ${path}`).toBe(code);
      expect(respond.mock.calls[0]![2], `${method} ${path}`).toEqual(headers);
      expect(resume, `${method} ${path}`).toHaveBeenCalledTimes(drains ? 1 : 0);
    }
  });

  it("compares the pathname raw, as the inline chain did", () => {
    const none = (path: string): void => {
      const { ctx, respond } = fakeCtx("GET", path);
      expect(dispatchRouteTable(ctx), path).toBe(false);
      expect(respond).not.toHaveBeenCalled();
    };
    // A trailing slash or a near-miss falls through to the chain (its final 404).
    none("/v1/cloud/session/");
    none("/v1/account/getting-started/");
    none("/v1/account/connector-decide/");
    none("/v1/account/ai-training/");
    none("/v1/account/legal-acceptance/");
    none("/v1/support-reports/");
    none("/v1/ui-events/x");
    none("/v1/account");
    none("/v1/account/");
    none("/v1/account/connectorsx");
    none("//v1/cloud/session");

    // `/v1/account/connectors/` + anything — empty, or holding `/` — is the
    // PATCH block, exactly like `pathname.startsWith("/v1/account/connectors/")`.
    for (const path of ["/v1/account/connectors/", "/v1/account/connectors/a/b", "/v1/account/connectors/%E0%A4%A"]) {
      const match = matchRoute(ROUTE_TABLE, "PATCH", path, new URLSearchParams());
      expect(match.kind, path).toBe("handler");
      if (match.kind === "handler") expect(match.entry.id).toBe("account.connectors.rename");
    }
  });

  it("matches {param} as one non-empty segment and {param*} as the raw rest", () => {
    const entry = { path: "/v1/x/{a}/y/{rest*}" } as RouteEntry;
    expect(matchPath(entry, "/v1/x/one/y/")).toEqual({ a: "one", rest: "" });
    expect(matchPath(entry, "/v1/x/one/y/p%2Fq/r")).toEqual({ a: "one", rest: "p%2Fq/r" });
    expect(matchPath(entry, "/v1/x//y/z")).toBeNull();
    expect(matchPath(entry, "/v1/x/one/two/y/z")).toBeNull();
    expect(matchPath(entry, "/v1/x/one/y")).toBeNull();
  });

  it("chooses between the two `/export` routes by format, in the chain's order: zip, then the rest", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      // The memory formats are gone: the bare block answers them its 400.
      ["?format=memory-claude", "export.skill"],
      ["?format=okf", "export.skill"],
      ["?format=zip", "export.zip"],
      ["?format=zip&versionId=v1", "export.zip"],
      ["?format=zip&format=okf", "export.zip"],
      ["?format=skill", "export.skill"],
      ["", "export.skill"],
      ["?format=", "export.skill"],
      ["?format=ZIP", "export.skill"],
      ["?format=pdf", "export.skill"],
    ];
    for (const [query, id] of cases) {
      for (const [prefix, twin] of [["/v1/workspaces/ws1", ""], ["/v1/workspaces/", ".empty-id"]] as const) {
        const url = new URL(`${prefix}/export${query}`, BASE);
        expect(matchRoute(ROUTE_TABLE, "GET", url.pathname, url.searchParams), `${url}`).toMatchObject({
          kind: "handler",
          entry: { id: `${id}${twin}` },
        });
        // A wrong method runs the same block (it answers its own 405).
        expect(matchRoute(ROUTE_TABLE, "POST", url.pathname, url.searchParams), `POST ${url}`).toMatchObject({
          kind: "wrong-method",
          entry: { id: `${id}${twin}` },
        });
      }
    }
    const at = (id: string): number => ROUTE_TABLE.find((e) => e.id === id)!.order;
    expect(at("export.zip")).toBeLessThan(at("export.skill"));
  });

  it("answers an unknown export format with the bare block's drained 400, before any service", () => {
    for (const path of ["/v1/workspaces/ws1/export", "/v1/workspaces/ws1/export?format=pdf", "/v1/workspaces//export?format=ZIP", "/v1/workspaces/ws1/export?format=memory-claude"]) {
      const { ctx, respond, resume } = fakeCtx("GET", path);
      expect(dispatchRouteTable(ctx), path).toBe(true);
      expect(respond, path).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]![0], path).toBe(400);
      expect((respond.mock.calls[0]![1] as { code: string; detail: string }).code).toBe("bad_request");
      expect((respond.mock.calls[0]![1] as { detail: string }).detail).toBe(
        'a workspace exports as "zip" (every document, markers kept) or "skill"'
      );
      expect(resume, path).toHaveBeenCalledTimes(1);
    }
  });

  /** A fake import request: `complete` says whether its body was already read whole. */
  function importCtx(method: string, path: string, complete: boolean, headers: Record<string, string>, deps: object = {}) {
    const fake = fakeCtx(method, path, deps);
    const res = { writeHead: vi.fn(), write: vi.fn(), end: vi.fn(), once: vi.fn(), off: vi.fn(), destroyed: false, writableFinished: false };
    Object.assign(fake.ctx, {
      req: { resume: fake.resume, on: vi.fn(), headers, complete, readableEnded: true, method },
      res,
      callerPrincipal: () => ({ principalId: "p1", principalKind: "human" }),
    });
    return { ...fake, res };
  }

  it("answers the import's wrong method and wrong body type through its draining responder", () => {
    for (const path of ["/v1/workspaces/ws1/import", "/v1/workspaces//import"]) {
      for (const method of METHODS) {
        if (method === "POST") continue;
        // A body already read whole takes the ordinary `respond`.
        const done = importCtx(method, path, true, {});
        expect(dispatchRouteTable(done.ctx), `${method} ${path}`).toBe(true);
        expect(done.respond).toHaveBeenCalledWith(405, { error: "method_not_allowed" }, undefined);
        expect(done.res.writeHead).not.toHaveBeenCalled();
        // A body still arriving: the answer goes out whole, `Connection: close`.
        const live = importCtx(method, path, false, {});
        expect(dispatchRouteTable(live.ctx), `${method} ${path}`).toBe(true);
        expect(live.respond).not.toHaveBeenCalled();
        expect(live.ctx.markResponded).toHaveBeenCalledTimes(1);
        expect(live.ctx.appendRequestRecord).toHaveBeenCalledWith(405);
        const json = JSON.stringify({ error: "method_not_allowed" });
        expect(live.res.writeHead).toHaveBeenCalledWith(405, {
          "x-request-id": "req",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(json)),
          Connection: "close",
        });
        expect(live.res.write).toHaveBeenCalledWith(Buffer.from(json, "utf8"));
      }
    }
    const typed = importCtx("POST", "/v1/workspaces/ws1/import", true, { "content-type": "text/plain" });
    expect(dispatchRouteTable(typed.ctx)).toBe(true);
    expect(typed.respond.mock.calls[0]![0]).toBe(400);
    expect((typed.respond.mock.calls[0]![1] as { detail: string }).detail).toBe("send the workspace archive as application/zip");
  });

  it("refuses an import while the listener's one import slot is held, reading the guard on the listener object", async () => {
    const importFiles = vi.fn();
    const deps = {
      authorize: async (_args: unknown, fn: () => Promise<unknown>) => ({ status: "ok", result: await fn() }),
      docStores: { resolve: vi.fn(async () => ({ ok: true, value: { importFiles } })) },
    };
    const { ctx, respond } = importCtx("POST", "/v1/workspaces/ws1/import", true, { "content-type": "application/zip" }, deps);
    const listener = ctx.listener;
    listener.importActive = true;
    expect(dispatchRouteTable(ctx)).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(importFiles).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]![0]).toBe(429);
    const body = respond.mock.calls[0]![1] as { code: string; detail: string };
    expect(body.code).toBe("rate_limited");
    expect(body.detail).toBe("another workspace import is running on this server; try again shortly");
    expect(respond.mock.calls[0]![2]).toEqual({ "Retry-After": "30" });
    // The refused request leaves the slot to the import that holds it.
    expect(listener.importActive).toBe(true);
  });

  /** A store whose calls are recorded, behind an `authorize` that admits every request. */
  function docDeps() {
    const ok = <V>(value: V) => ({ ok: true as const, value });
    const store = {
      list: vi.fn(async () => ok({ docs: [], nextCursor: null })),
      history: vi.fn(async () => ok({ items: [], nextCursor: null })),
      read: vi.fn(async (path: string) => ok({ path, encoding: "text", content: "", markers: [], versionId: "v1", contentHash: "h" })),
    };
    const resolve = vi.fn(async () => ok(store));
    const deps = {
      authorize: async (_args: unknown, fn: () => Promise<unknown>) => ({ status: "ok", result: await fn() }),
      docStores: { resolve },
      maxDocumentBytes: 1024,
    };
    return { deps, store, resolve };
  }

  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it("routes the documents by the LAST decoded segment, in the chain's order, shadowing documents named like a suffix", async () => {
    const W = "/v1/workspaces/ws%201/docs";
    // [method, path, the store call, its path, the DocOp the store resolved for]
    const cases: ReadonlyArray<readonly [string, string, "list" | "history" | "read", string | null, string | null]> = [
      ["GET", `${W}`, "list", null, null],
      ["GET", `${W}/`, "list", null, null],
      ["GET", `${W}/x/history`, "history", "x", "history"],
      ["GET", `${W}/a/hist%6Fry`, "history", "a", "history"],
      ["GET", `${W}/a/b/history`, "history", "a/b", "history"],
      // One segment is a document, whatever its name.
      ["GET", `${W}/history`, "read", "history", "read"],
      ["GET", `${W}/markers`, "read", "markers", "read"],
      // embed-image is POST-only: a GET reads the document of that name.
      ["GET", `${W}/x/embed-image`, "read", "x/embed-image", "read"],
      ["GET", `${W}/x/questions`, "read", "x", "read"],
      // The agents suffix is gone: `x/agents` is a document like any other.
      ["GET", `${W}/x/agents`, "read", "x/agents", "read"],
      ["GET", `${W}/a%2Fb.md`, "read", "a/b.md", "read"],
    ];
    for (const [method, path, call, docPath, docOp] of cases) {
      const { deps, store, resolve } = docDeps();
      const { ctx, respond } = fakeCtx(method, path, deps);
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
      await settle();
      expect(store[call], `${method} ${path}`).toHaveBeenCalledTimes(1);
      if (docPath !== null) expect((store[call].mock.calls[0] as unknown[])[0], `${method} ${path}`).toBe(docPath);
      expect((resolve.mock.calls[0] as unknown[])[0], `${method} ${path}`).toBe("ws 1");
      if (docOp !== null) expect((resolve.mock.calls[0] as unknown[])[1], `${method} ${path}`).toMatchObject({ docPath, docOp });
      expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(200);
    }
  });

  it("answers each document block's own refusal: segment decode, marker PATCH ahead of history, PUT with a version or export query", () => {
    const W = "/v1/workspaces/ws1/docs";
    // [method, path, status, code, drained]
    const cases: ReadonlyArray<readonly [string, string, number, string, boolean]> = [
      // An undecodable segment anywhere is the undrained 400 before any suffix.
      ["GET", `${W}/%E0%A4%A/history`, 400, "bad_request", false],
      ["POST", `${W}/a/%E0%A4%A/markers`, 400, "bad_request", false],
      // `x/markers/history`: the marker PATCH block owns it (segments >= 3,
      // second-last `markers`) ahead of history, so a GET is its 405.
      ["GET", `${W}/x/markers/history`, 405, "method_not_allowed", false],
      ["GET", `${W}/y/markers/abc`, 405, "method_not_allowed", false],
      // The suffix blocks' own wrong-method answers.
      ["GET", `${W}/a.md/markers`, 405, "method_not_allowed", false],
      ["GET", `${W}/a.md/approvals`, 405, "method_not_allowed", false],
      ["GET", `${W}/a.md/summary`, 405, "method_not_allowed", false],
      ["POST", `${W}/a.md/history`, 405, "method_not_allowed", false],
      ["PUT", `${W}/a.md/questions`, 405, "method_not_allowed", false],
      ["GET", `${W}/a.md/rollback`, 405, "method_not_allowed", false],
      // Document PUT is refused when `?versionId` or `?export` is present.
      ["PUT", `${W}/a.md?versionId=v1`, 405, "method_not_allowed", false],
      ["PUT", `${W}/a.md?export=pdf`, 405, "method_not_allowed", false],
      ["GET", `${W}/a.md?versionId=`, 400, "bad_request", false],
      ["GET", `${W}/a.md?export=nope`, 400, "bad_request", false],
      // The raw and section doors refuse before the method.
      ["GET", `${W}/a.md?raw=2`, 400, "bad_request", true],
      ["PUT", `${W}/a.md?raw=1`, 400, "bad_request", true],
      ["GET", `${W}/a.md?section=`, 400, "bad_request", true],
      // The core's final 405, and the list's, are undrained.
      ["DELETE", `${W}/a.md`, 405, "method_not_allowed", false],
      ["POST", `${W}/a.md`, 405, "method_not_allowed", false],
      ["PUT", `${W}`, 405, "method_not_allowed", false],
      ["DELETE", `${W}/`, 405, "method_not_allowed", false],
      ["GET", "/v1/workspaces//docs/a.md/markers", 405, "method_not_allowed", false],
    ];
    for (const [method, path, status, code, drains] of cases) {
      const url = new URL(path, BASE);
      const { ctx, respond, resume } = fakeCtx(method, url.pathname);
      Object.assign(ctx, { parsedUrl: url });
      expect(dispatchRouteTable(ctx), `${method} ${path}`).toBe(true);
      expect(respond, `${method} ${path}`).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]![0], `${method} ${path}`).toBe(status);
      const body = respond.mock.calls[0]![1] as { code?: string; error?: string };
      expect(body.code ?? body.error, `${method} ${path}`).toBe(code);
      expect(resume, `${method} ${path}`).toHaveBeenCalledTimes(drains ? 1 : 0);
    }
  });

  it("orders the document routes after every other workspace route, and their empty-id twins after those", () => {
    const at = (id: string): number => ROUTE_TABLE.find((e) => e.id === id)!.order;
    for (const id of Object.keys(DOC_SAMPLES)) {
      expect(at(id)).toBeGreaterThan(at("assets.read"));
      expect(at(`${id}.empty-id`)).toBeGreaterThan(at("assets.read.empty-id"));
    }
  });

  it("lets the lowest order own a path, and the method pick within it", () => {
    const h = vi.fn();
    const mk = (id: string, method: RouteEntry["method"], path: string, order: number): RouteEntry => ({
      id, method, path, order, admittedBy: "session", tokenClass: "unknown",
      wrongMethod: 405, wrongMethodDrains: true, handler: h,
    });
    const table = [
      mk("a.get", "GET", "/v1/t/{id}", 1),
      mk("b.post", "POST", "/v1/t/fixed", 2),
    ];
    // `a` owns /v1/t/fixed by order, so a POST there is a's wrong method, not b's handler.
    expect(matchRoute(table, "POST", "/v1/t/fixed", new URLSearchParams()).kind).toBe("wrong-method");
    expect(matchRoute(table, "GET", "/v1/t/fixed", new URLSearchParams())).toMatchObject({ kind: "handler", params: { id: "fixed" } });
  });
});

// ---------------------------------------------------------------------------
// Issue #1648 (specs/document-delete-design.md D22, I11): the three delete
// routes exist only with DRAFTMESH_DOCUMENT_DELETE=1.
// ---------------------------------------------------------------------------
describe("route table: the switched document-delete entries (#1648)", () => {
  const SWITCHED = ROUTE_TABLE.filter((e) => e.enabled !== undefined);
  const DELETE_SWITCHED = SWITCHED.filter((e) => !e.id.startsWith("workspaces.policy."));

  it("switches exactly the delete entry (and its empty-id twin), the deleted list and the policy file door, with their token classes", () => {
    expect(SWITCHED.map((e) => [e.id, e.method, e.path, e.tokenClass, e.admittedBy]).sort()).toEqual(
      [
        ["docs.delete", "DELETE", "/v1/workspaces/{ws}/docs/{rest*}", "document-delete", "session-or-token"],
        ["docs.delete.empty-id", "DELETE", "/v1/workspaces//docs/{rest*}", "unknown", "session"],
        ["workspaces.deleted", "GET", "/v1/workspaces/{ws}/deleted", "deleted-list", "session-or-token"],
        ["workspaces.policy.get", "GET", "/v1/workspaces/{ws}/policy", "policy-read", "session-or-token"],
        ["workspaces.policy.put", "PUT", "/v1/workspaces/{ws}/policy", "policy-write", "session"],
      ].sort()
    );
    for (const entry of DELETE_SWITCHED) {
      expect(entry.enabled!({} as never), entry.id).toBe(false);
      expect(entry.enabled!({ documentDelete: true } as never), entry.id).toBe(true);
    }
  });

  it("off: the matcher never hands a request to a switched entry — the default asks no switch, and off answers no", () => {
    for (const entry of SWITCHED) {
      const sample = new URL(sampleFor(entry), BASE);
      for (const isEnabled of [undefined, (e: RouteEntry) => e.enabled === undefined || e.enabled({} as never)]) {
        const match = matchRoute(ROUTE_TABLE, entry.method, sample.pathname, sample.searchParams, isEnabled);
        if (match.kind !== "none") expect(match.entry.enabled, entry.id).toBeUndefined();
      }
    }
    // The deleted list's path is owned by nothing: the listener's own chain answers it, as before.
    expect(matchRoute(ROUTE_TABLE, "GET", "/v1/workspaces/ws1/deleted", new URLSearchParams()).kind).toBe("none");
    const { ctx } = fakeCtx("GET", "/v1/workspaces/ws1/deleted");
    expect(dispatchRouteTable(ctx)).toBe(false);
    // A DELETE of a document is an undeclared method on the document path again: the
    // core's handler, whose 405 is the answer main gives.
    const del = matchRoute(ROUTE_TABLE, "DELETE", "/v1/workspaces/ws1/docs/a.md", new URLSearchParams("baseVersionId=v1"));
    expect(del.kind).toBe("wrong-method");
    if (del.kind === "wrong-method") expect(del.entry.id).toBe("docs.get");
    const { ctx: delCtx, respond, resume } = fakeCtx("DELETE", "/v1/workspaces/ws1/docs/a.md?baseVersionId=v1");
    expect(dispatchRouteTable(delCtx)).toBe(true);
    expect(respond).toHaveBeenCalledWith(405, { error: "method_not_allowed" });
    expect(resume).not.toHaveBeenCalled();
    // A POST to `…/restore` is the core's 405 too, as on main.
    const { ctx: postCtx, respond: postRespond } = fakeCtx("POST", "/v1/workspaces/ws1/docs/a.md/restore");
    expect(dispatchRouteTable(postCtx)).toBe(true);
    expect(postRespond).toHaveBeenCalledWith(405, { error: "method_not_allowed" });
  });

  it("on: a DELETE of a document and the deleted list reach their entries; `/v1/workspaces//deleted` stays unowned", () => {
    const on = (e: RouteEntry) => e.enabled === undefined || e.enabled({ documentDelete: true } as never);
    const del = matchRoute(ROUTE_TABLE, "DELETE", "/v1/workspaces/ws1/docs/a.md", new URLSearchParams("baseVersionId=v1"), on);
    expect(del.kind === "handler" && del.entry.id).toBe("docs.delete");
    const list = matchRoute(ROUTE_TABLE, "GET", "/v1/workspaces/ws1/deleted", new URLSearchParams(), on);
    expect(list.kind === "handler" && list.entry.id).toBe("workspaces.deleted");
    expect(matchRoute(ROUTE_TABLE, "GET", "/v1/workspaces//deleted", new URLSearchParams(), on).kind).toBe("none");
    expect(matchRoute(ROUTE_TABLE, "GET", "/v1/workspaces/ws1/deleted/", new URLSearchParams(), on).kind).toBe("none");
    // A missing base is the contract's 400, for every path and caller, before any resolve.
    const { ctx, respond } = fakeCtx("DELETE", "/v1/workspaces/ws1/docs/a.md", { documentDelete: true });
    expect(dispatchRouteTable(ctx)).toBe(true);
    expect(respond).toHaveBeenCalledWith(400, errorEnvelope("base_required").body);
  });
});


// ---------------------------------------------------------------------------
// Phase 4: the policy file door exists only with the `policyFile` seam composed.
// ---------------------------------------------------------------------------
describe("route table: the policy file entries (Phase 4)", () => {
  const POLICY = ROUTE_TABLE.filter((e) => e.id.startsWith("workspaces.policy."));

  it("are switched on the seam alone, not on the delete switch", () => {
    expect(POLICY.map((e) => e.id).sort()).toEqual(["workspaces.policy.get", "workspaces.policy.put"]);
    for (const entry of POLICY) {
      expect(entry.enabled!({} as never), entry.id).toBe(false);
      expect(entry.enabled!({ documentDelete: true } as never), entry.id).toBe(false);
      expect(entry.enabled!({ policyFile: {} } as never), entry.id).toBe(true);
    }
  });

  it("carry the classifier's token class: GET allowed, PUT denied, every other method unknown", () => {
    expect(classifyApiTokenRoute("GET", `${BASE}/v1/workspaces/ws1/policy`)).toMatchObject({ kind: "allow", routeClass: "policy-read" });
    expect(classifyApiTokenRoute("PUT", `${BASE}/v1/workspaces/ws1/policy`)).toMatchObject({ kind: "deny", routeClass: "policy-write" });
    expect(classifyApiTokenRoute("DELETE", `${BASE}/v1/workspaces/ws1/policy`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
  });

  it("without the seam the path is owned by nothing, so the listener's chain answers it as before", () => {
    const off = (e: RouteEntry) => e.enabled === undefined || e.enabled({} as never);
    for (const method of ["GET", "PUT"]) {
      expect(matchRoute(ROUTE_TABLE, method, "/v1/workspaces/ws1/policy", new URLSearchParams(), off).kind).toBe("none");
    }
    const { ctx } = fakeCtx("GET", "/v1/workspaces/ws1/policy");
    expect(dispatchRouteTable(ctx)).toBe(false);
  });

  it("with the seam: GET and PUT reach their entries, DELETE is a drained 405", () => {
    const on = (e: RouteEntry) => e.enabled === undefined || e.enabled(SWITCHES_ON as never);
    const get = matchRoute(ROUTE_TABLE, "GET", "/v1/workspaces/ws1/policy", new URLSearchParams(), on);
    expect(get.kind === "handler" && get.entry.id).toBe("workspaces.policy.get");
    const put = matchRoute(ROUTE_TABLE, "PUT", "/v1/workspaces/ws1/policy", new URLSearchParams(), on);
    expect(put.kind === "handler" && put.entry.id).toBe("workspaces.policy.put");
    const { ctx, respond, resume } = fakeCtx("DELETE", "/v1/workspaces/ws1/policy", SWITCHES_ON);
    expect(dispatchRouteTable(ctx)).toBe(true);
    expect(respond).toHaveBeenCalledWith(405, { error: "method_not_allowed" });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("the rename entry is reachable by a token now (document-rename, document-policy)", () => {
    const rename = ROUTE_TABLE.find((e) => e.id === "workspaces.rename")!;
    expect([rename.admittedBy, rename.tokenClass]).toEqual(["session-or-token", "document-rename"]);
    expect(classifyApiTokenRoute("POST", `${BASE}/v1/workspaces/ws1/rename`)).toMatchObject({ kind: "allow", routeClass: "document-rename" });
  });
});
