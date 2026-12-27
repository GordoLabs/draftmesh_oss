// DraftMesh's own OAuth for /mcp: what a client may register, how redirect URIs match, and the token
// endpoint's refusals. The whole flow against a composed host is in mcp-authorize-e2e.test.ts.
import { describe, expect, it } from "vitest";
import {
  OAUTH_CLIENT_ID_PREFIX,
  decodeClientId,
  encodeClientId,
  isAllowedRedirectUri,
  redirectUriRegistered,
} from "../../src/oss/mcp-authorize.js";

const rawId = (value: unknown): string => OAUTH_CLIENT_ID_PREFIX + Buffer.from(JSON.stringify(value)).toString("base64url");

describe("redirect URIs", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "https://vscode.dev/redirect",
    "http://localhost:8787/callback",
    "http://127.0.0.1:33418",
    "http://[::1]:9000/cb",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "com.example.app:/callback",
  ])("allows %s", (uri) => expect(isAllowedRedirectUri(uri)).toBe(true));

  it.each([
    "http://example.com/cb",
    "http://localhost.example.com/cb",
    "http://192.168.1.4/cb",
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "intent://x",
    "https://user:pw@example.com/cb",
    "https://example.com/cb#frag",
    "https://example.com/a b",
    "https://example.com/\r\nX: y",
    "https:\\\\example.com",
    "/cb",
    "",
    `https://example.com/${"a".repeat(600)}`,
    42,
  ])("refuses %s", (uri) => expect(isAllowedRedirectUri(uri)).toBe(false));

  it("matches exactly, except the port of a loopback address", () => {
    const client = { name: "x", redirectUris: ["https://claude.ai/cb", "http://localhost/callback"] };
    expect(redirectUriRegistered(client, "https://claude.ai/cb")).toBe(true);
    expect(redirectUriRegistered(client, "http://localhost:51234/callback")).toBe(true);
    for (const uri of [
      "https://claude.ai:8443/cb",
      "https://claude.ai/cb/",
      "https://claude.ai/cb?x=1",
      "https://claude.ai.evil.example/cb",
      "http://127.0.0.1:51234/callback",
      "http://localhost:51234/other",
    ]) {
      expect(redirectUriRegistered(client, uri), uri).toBe(false);
    }
  });
});

describe("client ids", () => {
  it("round-trips a registration", () => {
    const client = { name: "Claude", redirectUris: ["https://claude.ai/cb"] };
    expect(decodeClientId(encodeClientId(client))).toEqual(client);
  });

  it("re-checks what an id claims", () => {
    for (const id of [
      "",
      "abc",
      `${OAUTH_CLIENT_ID_PREFIX}!!!`,
      rawId({ name: "x" }),
      rawId(["x"]),
      rawId(["x", "javascript:alert(1)"]),
      rawId(["x", "https://ok.example/cb", "http://evil.example/cb"]),
      rawId(["Clau\u202ede", "https://ok.example/cb"]),
      rawId(["x".repeat(81), "https://ok.example/cb"]),
      `${encodeClientId({ name: "x", redirectUris: ["https://ok.example/cb"] })}=`,
      null,
    ]) {
      expect(decodeClientId(id), String(id)).toBeNull();
    }
  });
});
