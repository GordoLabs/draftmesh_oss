import { describe, expect, it } from "vitest";
import { API_TOKEN_ROUTE_POLICY, classifyApiTokenRoute } from "../src/auth/local-agent-policy.js";

const W = "/v1/workspaces/registered";
const D = `${W}/docs/nested/doc.md`;

describe("API token REST route policy", () => {
  it("makes an explicit decision for every route class", () => {
    // The Record<AgentRouteClass, …> type forces a key per class; this pins
    // that each one is a decision, never a placeholder.
    for (const decision of Object.values(API_TOKEN_ROUTE_POLICY)) {
      expect(["allow", "document-policy", "deny"]).toContain(decision);
    }
  });

  it.each([
    ["GET", "/v1/workspaces", "workspace-list"],
    ["GET", D, "document-read"],
    ["PUT", D, "document-save"],
    ["POST", `${D}/markers`, "marker-add"],
    ["GET", `${W}/assets/image.png`, "asset-read"],
    ["POST", `${W}/search`, "search"],
    ["GET", `${W}/export`, "export"],
    // #1506: `draftmesh ws import` reaches its route; the resolver decides
    // which token may import.
    ["POST", `${W}/import`, "import"],
    ["GET", "/v1/identity", "identity-read"],
    // #1407: `draftmesh logout` — a token revoking itself.
    ["DELETE", "/v1/auth/cli-token", "token-self-revoke"],
    // Phase 4: document-policy classes reach their route; the workspace
    // policy decorator decides each call.
    ["POST", `${D}/approvals`, "approval"],
    ["POST", `${D}/rollback`, "rollback"],
    ["POST", `${W}/rename`, "document-rename"],
    // Phase 4: the policy file read.
    ["GET", `${W}/policy`, "policy-read"],
  ])("allows %s %s as %s", (method, path, routeClass) => {
    expect(classifyApiTokenRoute(method, path)).toMatchObject({ kind: "allow", routeClass });
  });

  it.each([
    ["POST", "/v1/workspaces", "workspace-register"],
    // Phase 4: the policy file write is owner-only through a session.
    ["PUT", `${W}/policy`, "policy-write"],
    ["DELETE", `${W}/policy`, "unknown"],
    ["POST", `${W}/policy`, "unknown"],
    ["PATCH", W, "workspace-lifecycle"],
    ["DELETE", W, "workspace-lifecycle"],
    ["GET", `${W}/mentionables`, "sharing"],
    // Sharing, guest links and access requests are gone: their old paths are unknown, still denied.
    ["GET", `${W}/shares`, "unknown"],
    ["POST", `${W}/guest-links`, "unknown"],
    ["POST", `${W}/access-requests`, "unknown"],
    ["GET", "/v1/access-requests", "unknown"],
    ["GET", "/v1/shared-with-me", "unknown"],
    // Agents, links, memory and frames are gone: their old paths are unknown, still denied.
    ["GET", "/v1/agents", "unknown"],
    ["PUT", `${W}/links/parent`, "unknown"],
    ["POST", `${W}/memory`, "unknown"],
    ["POST", `${W}/link-requests`, "unknown"],
    ["GET", "/v1/mcp", "unknown"],
    ["GET", "/doc-frame/t/a.html", "unknown"],
    // The admin console is gone: its old paths are unknown, still denied.
    ["GET", "/v1/admin/overview", "unknown"],
    ["POST", "/v1/billing/checkout-session", "unknown"],
    ["GET", "/v1/api-tokens", "api-tokens"],
    // Personal agents are gone: their old paths are unknown, still denied.
    ["GET", "/v1/personal-agents", "unknown"],
    ["POST", "/v1/personal-agents/a1/revoke", "unknown"],
    ["GET", "/v1/events", "events"],
    ["PUT", "/v1/identity", "identity"],
    // The takedown and deletion operator doors are gone: unknown, still denied.
    ["POST", "/v1/operator/takedowns", "unknown"],
    ["GET", "/v1/operator/deletions", "unknown"],
    ["GET", `${W}/takedowns`, "unknown"],
  ])("denies %s %s as %s", (method, path, routeClass) => {
    expect(classifyApiTokenRoute(method, path)).toMatchObject({ kind: "deny", routeClass });
  });

  it("retains a decoded workspace id for scope checks on allowed and denied routes", () => {
    expect(classifyApiTokenRoute("GET", "/v1/workspaces/a%2Fb/docs/a.md")).toMatchObject({
      kind: "allow",
      workspaceId: "a/b",
    });
    expect(classifyApiTokenRoute("POST", "/v1/workspaces/a%2Fb/docs/a.md/approvals")).toMatchObject({
      kind: "allow",
      workspaceId: "a/b",
    });
    expect(classifyApiTokenRoute("POST", "/v1/workspaces/a%2Fb/rename")).toMatchObject({
      kind: "allow",
      routeClass: "document-rename",
      workspaceId: "a/b",
    });
    expect(classifyApiTokenRoute("PUT", "/v1/workspaces/a%2Fb/policy")).toMatchObject({
      kind: "deny",
      workspaceId: "a/b",
    });
  });

  it("#1407: lets a token revoke itself only — it can never mint a token", () => {
    for (const method of ["POST", "GET", "PUT", "PATCH"]) {
      expect(classifyApiTokenRoute(method, "/v1/auth/cli-token")).toMatchObject({ kind: "deny", routeClass: "unknown" });
    }
    expect(classifyApiTokenRoute("GET", "/v1/auth/cli-config")).toMatchObject({ kind: "deny" });
    expect(classifyApiTokenRoute("DELETE", "/v1/auth/cli-token/other")).toMatchObject({ kind: "deny" });
    expect(API_TOKEN_ROUTE_POLICY["api-tokens"]).toBe("deny");
  });

  it("#1506: only POST on the exact import path is the import route", () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      expect(classifyApiTokenRoute(method, `${W}/import`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    }
    expect(classifyApiTokenRoute("POST", `${W}/import/extra`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("POST", `${W}/export`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("POST", `${W}/import?x=1`)).toMatchObject({ kind: "allow", routeClass: "import", workspaceId: "registered" });
  });

  it("#1656: classifies a doubled interior slash as dispatch routes it", () => {
    expect(classifyApiTokenRoute("GET", `${W}/docs/nested//doc.md/history`)).toMatchObject({ routeClass: "document-history" });
    expect(classifyApiTokenRoute("PATCH", `${W}/docs/nested/doc.md/markers//m1`)).toMatchObject({ routeClass: "marker-patch" });
    expect(classifyApiTokenRoute("GET", `${W}/docs/nested//doc.md`)).toMatchObject({ routeClass: "document-read" });
  });

  it("fails closed on unknown paths, malformed URLs and absent methods", () => {
    expect(classifyApiTokenRoute("GET", "/v1/future")).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("GET", "http://[")).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute(undefined, D)).toMatchObject({ kind: "deny", routeClass: "unknown" });
  });
});

// Issue #1648 (specs/document-delete-design.md D3, D4, D22, I11): the three
// delete routes, classified exactly as dispatch serves them — and only with
// the switch on.
describe("API token REST route policy: document delete (#1648)", () => {
  const ON = { documentDelete: true };
  const SAMPLES: ReadonlyArray<readonly [string, string]> = [
    ["DELETE", `${D}?baseVersionId=v1`],
    ["POST", `${D}/restore`],
    ["GET", `${W}/deleted`],
  ];

  it("off (the default, and an explicit off): every one is `unknown` and denied, exactly as before the build", () => {
    for (const [method, path] of SAMPLES) {
      expect(classifyApiTokenRoute(method, path)).toMatchObject({ kind: "deny", routeClass: "unknown" });
      expect(classifyApiTokenRoute(method, path, { documentDelete: false })).toMatchObject({ kind: "deny", routeClass: "unknown" });
    }
  });

  it("on: each reaches its own class, which allows (the resolver decides which token acts)", () => {
    expect(classifyApiTokenRoute("DELETE", `${D}?baseVersionId=v1`, ON)).toMatchObject({ kind: "allow", routeClass: "document-delete", workspaceId: "registered" });
    expect(classifyApiTokenRoute("POST", `${D}/restore`, ON)).toMatchObject({ kind: "allow", routeClass: "document-restore", workspaceId: "registered" });
    expect(classifyApiTokenRoute("GET", `${W}/deleted`, ON)).toMatchObject({ kind: "allow", routeClass: "deleted-list", workspaceId: "registered" });
    expect(API_TOKEN_ROUTE_POLICY["document-delete"]).toBe("allow");
    expect(API_TOKEN_ROUTE_POLICY["document-restore"]).toBe("allow");
    expect(API_TOKEN_ROUTE_POLICY["deleted-list"]).toBe("allow");
  });

  it("on: only the method dispatch serves; every other method keeps its class", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(classifyApiTokenRoute(method, `${W}/deleted`, ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    }
    expect(classifyApiTokenRoute("GET", `${W}/deleted/`, ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("GET", "/v1/workspaces//deleted", ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    // `restore` is POST only: a document named `restore` reads and saves as a document.
    expect(classifyApiTokenRoute("GET", `${D}/restore`, ON)).toMatchObject({ kind: "allow", routeClass: "document-read" });
    expect(classifyApiTokenRoute("PUT", `${D}/restore`, ON)).toMatchObject({ kind: "allow", routeClass: "document-save" });
    expect(classifyApiTokenRoute("DELETE", `${W}/docs/restore`, ON)).toMatchObject({ routeClass: "document-delete" });
    expect(classifyApiTokenRoute("POST", `${W}/docs/restore`, ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    // A folder named `deleted` is a document path like any other.
    expect(classifyApiTokenRoute("GET", `${W}/docs/deleted/a.md`, ON)).toMatchObject({ routeClass: "document-read" });
    expect(classifyApiTokenRoute("DELETE", `${W}/docs/deleted/a.md`, ON)).toMatchObject({ routeClass: "document-delete" });
    // A suffix route keeps its own class for DELETE (dispatch reaches it first).
    expect(classifyApiTokenRoute("DELETE", `${D}/history`, ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("DELETE", `${D}/rollback`, ON)).toMatchObject({ kind: "allow", routeClass: "rollback" });
    // The `/agents` suffix route is gone: `a.md/agents` is a document path like any other.
    expect(classifyApiTokenRoute("DELETE", `${D}/agents`, ON)).toMatchObject({ routeClass: "document-delete" });
    expect(classifyApiTokenRoute("DELETE", `${W}/docs/`, ON)).toMatchObject({ kind: "deny", routeClass: "unknown" });
  });

  it("on: a doubled interior slash collapses first, as dispatch does (#1656)", () => {
    expect(classifyApiTokenRoute("POST", `${W}/docs/a.md//restore`, ON)).toMatchObject({ routeClass: "document-restore" });
    expect(classifyApiTokenRoute("DELETE", `${W}/docs/nested//doc.md`, ON)).toMatchObject({ routeClass: "document-delete" });
  });
});

// Purge is gone: the old door is an unknown route, denied to every token.
describe("API token REST route policy: the removed purge door", () => {
  it("classifies every method on `{ws}/purge` as `unknown` and denies it", () => {
    for (const flags of [undefined, { documentDelete: true }]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        expect(classifyApiTokenRoute(method, `${W}/purge`, flags)).toMatchObject({ kind: "deny", routeClass: "unknown" });
      }
    }
    // A document named `purge` is a document path like any other.
    expect(classifyApiTokenRoute("GET", `${W}/docs/purge`)).toMatchObject({ routeClass: "document-read" });
  });

  it("a document named `reviewers` or `guest-comment-visibility` is a document", () => {
    expect(classifyApiTokenRoute("GET", `${D}/reviewers`)).toMatchObject({ kind: "allow", routeClass: "document-read" });
    expect(classifyApiTokenRoute("GET", `${D}/guest-comment-visibility`)).toMatchObject({ kind: "allow", routeClass: "document-read" });
  });
});

// Phase 4: approval, rollback and rename are "document-policy" — a token
// reaches the route and the workspace policy decorator decides each call.
// The policy file is read-allow, write-deny, and only at its exact path.
describe("API token REST route policy: Phase 4 document-policy and the policy file", () => {
  it("maps the Phase 4 classes as the contract fixes them", () => {
    expect(API_TOKEN_ROUTE_POLICY.approval).toBe("document-policy");
    expect(API_TOKEN_ROUTE_POLICY.rollback).toBe("document-policy");
    expect(API_TOKEN_ROUTE_POLICY["document-rename"]).toBe("document-policy");
    expect(API_TOKEN_ROUTE_POLICY["policy-read"]).toBe("allow");
    expect(API_TOKEN_ROUTE_POLICY["policy-write"]).toBe("deny");
    expect(API_TOKEN_ROUTE_POLICY["workspace-lifecycle"]).toBe("deny");
  });

  it("classifies only the exact rename and policy paths; anything under them stays denied", () => {
    expect(classifyApiTokenRoute("POST", `${W}/rename/x`)).toMatchObject({ kind: "deny", routeClass: "workspace-lifecycle" });
    expect(classifyApiTokenRoute("GET", `${W}/policy/x`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    expect(classifyApiTokenRoute("GET", `${W}/policy/`)).toMatchObject({ kind: "deny", routeClass: "unknown" });
    // A query never changes the class.
    expect(classifyApiTokenRoute("GET", `${W}/policy?path=a.md`)).toMatchObject({ kind: "allow", routeClass: "policy-read", workspaceId: "registered" });
    // A document named `policy` or `rename` is a document like any other.
    expect(classifyApiTokenRoute("PUT", `${W}/docs/policy`)).toMatchObject({ kind: "allow", routeClass: "document-save" });
    expect(classifyApiTokenRoute("GET", `${W}/docs/rename`)).toMatchObject({ kind: "allow", routeClass: "document-read" });
  });
});
