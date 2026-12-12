import { describe, expect, it } from "vitest";
import { docAccessContext } from "../src/docs/access-context.js";

const encode = (value: object): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

describe("REST token trusted access context", () => {
  it("decodes personal-token scope and registered-agent re-resolution identity", () => {
    expect(docAccessContext({
      "x-dm-principal-id": "user_1",
      "x-dm-principal-org": "org_1",
      "x-dm-api-token": encode({ id: "s1", name: "Deploy", workspaceId: "w1", capability: "comment" }),
    }).apiToken).toEqual({ id: "s1", name: "Deploy", workspaceId: "w1", capability: "comment" });

    // #1001: the expiry rides along when the front listener sends it.
    expect(docAccessContext({
      "x-dm-api-token": encode({ id: "s1", name: "Deploy", workspaceId: null, capability: "view", expiresAt: "2026-11-17T00:00:00.000Z" }),
    }).apiToken).toEqual({ id: "s1", name: "Deploy", workspaceId: null, capability: "view", expiresAt: "2026-11-17T00:00:00.000Z" });

    expect(docAccessContext({
      "x-dm-principal-id": "p_agent",
      "x-dm-api-agent": encode({ token: "dm_agt_secret", principalId: "p_agent", name: "Release Bot" }),
    }).apiAgent).toEqual({ token: "dm_agt_secret", principalId: "p_agent", name: "Release Bot" });
  });

  it("decodes the personal agent a bound token writes as (#1169)", () => {
    const agent = { id: "a1", principalId: "p_jig", name: "Jig — Tomasz Nowak" };
    expect(docAccessContext({
      "x-dm-api-token": encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit", agent }),
    }).apiToken).toEqual({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit", agent });
  });

  it.each([
    encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit", agent: null }),
    encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit", agent: { id: "a1", principalId: "", name: "Jig" } }),
    encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit", agent: { id: "a1", principalId: "p", name: 3 } }),
  ])("drops a token context whose agent binding is malformed, never degrading it to unbound", (value) => {
    const ctx = docAccessContext({ "x-dm-principal-id": "user_1", "x-dm-api-token": value });
    expect(ctx.apiToken).toBeUndefined();
    // ...and refuses the request rather than serving it as the human behind it.
    expect(ctx.principalId).toBeNull();
  });

  it("keeps the verified principal when no credential header is present", () => {
    expect(docAccessContext({ "x-dm-principal-id": "user_1" }).principalId).toBe("user_1");
  });

  it.each([
    "not-base64-json",
    encode({ id: "s1", name: "Deploy", workspaceId: null, capability: "owner" }),
    encode({ id: "s1", name: "", workspaceId: null, capability: "view" }),
  ])("drops malformed personal-token context", (value) => {
    expect(docAccessContext({ "x-dm-api-token": value }).apiToken).toBeUndefined();
  });

  it("carries the agent's session row id when the front sends one (#1609)", () => {
    expect(docAccessContext({
      "x-dm-principal-id": "p_agent",
      "x-dm-api-agent": encode({ token: "dm_agt_secret", principalId: "p_agent", name: "Bot", sessionId: "01JSESSION0000000000000000" }),
    }).apiAgent).toEqual({ token: "dm_agt_secret", principalId: "p_agent", name: "Bot", sessionId: "01JSESSION0000000000000000" });
  });

  it.each([
    { sessionId: 7 },
    { sessionId: "" },
    { sessionId: null },
    { sessionId: "x".repeat(129) },
  ])("a malformed session row id drops only that field, never the agent or the request (#1609): %j", (extra) => {
    const ctx = docAccessContext({
      "x-dm-principal-id": "p_agent",
      "x-dm-api-agent": encode({ token: "dm_agt_secret", principalId: "p_agent", name: "Bot", ...extra }),
    });
    expect(ctx.apiAgent).toEqual({ token: "dm_agt_secret", principalId: "p_agent", name: "Bot" });
    expect(ctx.principalId).toBe("p_agent");
  });

  it("drops an unprefixed registered-agent credential", () => {
    expect(docAccessContext({
      "x-dm-api-agent": encode({ token: "legacy", principalId: "p_agent", name: "Bot" }),
    }).apiAgent).toBeUndefined();
  });
});
