/*
 * Phase 6 (workos): live check of the WorkOS upstream against a WorkOS STAGING environment.
 * Skips unless DRAFTMESH_TEST_WORKOS_API_KEY and DRAFTMESH_TEST_WORKOS_CLIENT_ID are set.
 * Optional: DRAFTMESH_TEST_WORKOS_AUTHKIT_DOMAIN (host only, e.g. example.authkit.app).
 * This file never prints the API key.
 *
 * Manual staging runbook (acceptance for "a WorkOS staging round trip"):
 *
 * 1. In the WorkOS staging dashboard:
 *    - add the redirect URI   http://127.0.0.1:4400/auth/callback
 *    - add the sign-out redirect   http://127.0.0.1:4400/auth/login?signed_out=1
 *      (WorkOS only honours a returnTo listed under the environment's sign-out redirects;
 *      any other value is refused by WorkOS, not DraftMesh)
 *    - for MCP, enable AuthKit -> Applications -> MCP / dynamic client registration.
 * 2. Run:
 *      DRAFTMESH_AUTH_PROVIDER=workos DRAFTMESH_WORKOS_CLIENT_ID=... DRAFTMESH_WORKOS_API_KEY=... \
 *      DRAFTMESH_WORKOS_AUTHKIT_DOMAIN=... draftmesh start
 * 3. Open the printed setup link, then "Continue with WorkOS", and sign in. You land in the app as
 *    the owner.
 * 4. `draftmesh login`, approve -> `draftmesh whoami` works.
 * 5. `claude mcp add --transport http dm http://127.0.0.1:4400/mcp` -> the OAuth browser flow ->
 *    the `whoami` tool reports `credential: "oauth"`.
 * 6. Sign out -> you land on the WorkOS sign-out page and then the signed-out page.
 */
import { describe, expect, it } from "vitest";
import { createWorkosUpstream } from "@draftmesh/server/auth/providers/workos";

const API_KEY = process.env.DRAFTMESH_TEST_WORKOS_API_KEY ?? "";
const CLIENT_ID = process.env.DRAFTMESH_TEST_WORKOS_CLIENT_ID ?? "";
const AUTHKIT_DOMAIN = process.env.DRAFTMESH_TEST_WORKOS_AUTHKIT_DOMAIN || null;

describe.skipIf(!process.env.DRAFTMESH_TEST_WORKOS_API_KEY || !process.env.DRAFTMESH_TEST_WORKOS_CLIENT_ID)(
  "workos upstream (live staging)",
  () => {
    const up = () =>
      createWorkosUpstream({
        clientId: CLIENT_ID,
        apiKey: API_KEY,
        authkitDomain: AUTHKIT_DOMAIN,
        endSessionOnLogout: true,
        name: "WorkOS",
        organizationId: null,
        joinRole: "commenter",
      });

    it("starts with the real SDK", async () => {
      const lines: string[] = [];
      await expect(up().start((l) => lines.push(l))).resolves.toBeUndefined();
      expect(lines.join("\n")).not.toContain(API_KEY);
      expect(lines[0]).toContain("signing in with");
    });

    it("returns an https authorization URL carrying the client id", async () => {
      const url = await up().authorizationUrl({
        redirectUri: "http://127.0.0.1:4400/auth/callback",
        state: "s".repeat(43),
        nonce: "n".repeat(43),
        codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      });
      expect(url.startsWith("https://")).toBe(true);
      expect(url).toContain(CLIENT_ID);
      expect(url).not.toContain(API_KEY);
    });

    it.skipIf(!AUTHKIT_DOMAIN)("serves AuthKit metadata with a matching issuer and DCR", async () => {
      const as = await up().mcpAuthorizationServer({ resourceUri: "http://127.0.0.1:4400/mcp" });
      expect(as).not.toBeNull();
      const doc = await as!.metadata();
      expect(doc.issuer).toBe(`https://${AUTHKIT_DOMAIN}`);
      expect(typeof doc.registration_endpoint).toBe("string");
    }, 20_000);
  },
);
