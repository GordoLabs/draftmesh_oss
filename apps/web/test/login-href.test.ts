// The "Sign in" controls must hand the current location to /auth/login, or the
// deep link the user clicked is gone by the time sign-in sends them back.
import { describe, it, expect } from "vitest";
import { buildDeepLinkHref } from "../src/workspaces/deep-link-param";
import { buildLoginHref } from "../src/workspaces/login-href";

const ORIGIN = "https://docs.example.com";

function returnToOf(href: string): string | null {
  return new URLSearchParams(href.slice("/auth/login?".length)).get("return_to");
}

describe("buildLoginHref", () => {
  it("round-trips path, search and hash inside return_to", () => {
    const href = buildLoginHref(`${ORIGIN}/docs/view?openWs=01HX9Z8Y7W6V5T4S3R2Q1P0N0M&doc=specs/plan.md#retention`);
    expect(href.startsWith("/auth/login?return_to=")).toBe(true);
    // The fragment is the section anchor — it is never sent to a server on its
    // own, so it has to survive INSIDE the parameter value.
    expect(returnToOf(href)).toBe("/docs/view?openWs=01HX9Z8Y7W6V5T4S3R2Q1P0N0M&doc=specs/plan.md#retention");
  });

  it("carries a directory deep link", () => {
    expect(returnToOf(buildLoginHref(`${ORIGIN}/?openWs=W1&dir=specs/api`))).toBe("/?openWs=W1&dir=specs/api");
  });

  it("omits return_to on a bare app root — nothing to preserve", () => {
    expect(buildLoginHref(`${ORIGIN}/`)).toBe("/auth/login");
  });

  it("sends no return_to at all when the current pathname is invalid", () => {
    expect(buildLoginHref(`${ORIGIN}/mistyped?openWs=W1&doc=secret.md`, { preserveReturnTo: false })).toBe(
      "/auth/login",
    );
  });

  it("omits return_to when already inside the auth flow", () => {
    expect(buildLoginHref(`${ORIGIN}/auth/callback?code=x`)).toBe("/auth/login");
  });

  it("percent-encodes the destination so its & and # cannot split the login URL", () => {
    const href = buildLoginHref(`${ORIGIN}/?openWs=W1&doc=a.md#s`);
    expect(href).not.toContain("#");
    expect(href.split("&").length).toBe(1);
  });

  it("degrades to a plain login URL for an unparseable location", () => {
    expect(buildLoginHref("not a url")).toBe("/auth/login");
  });

  it("never adds ref or UTM parameters, and passes the location's own through untouched", () => {
    const plain = buildLoginHref(`${ORIGIN}/?openWs=W1&doc=a.md`);
    expect(plain).not.toMatch(/ref%3D|utm_|screen_hint|organization_id/);
    expect([...new URLSearchParams(plain.split("?")[1]).keys()]).toEqual(["return_to"]);

    const tagged = `/?utm_source=hn&ref=www&openWs=W1`;
    expect(returnToOf(buildLoginHref(`${ORIGIN}${tagged}`))).toBe(tagged);
  });
});

// The invite link survives sign-in unchanged.
describe("invite deep link round trip", () => {
  const invite = buildDeepLinkHref(`${ORIGIN}/`, {
    ws: "01HX9Z8Y7W6V5T4S3R2Q1P0N0M",
    docPath: "specs/plan.md",
    section: null,
  });

  it("the invite link survives into return_to byte-for-byte", () => {
    const u = new URL(invite);
    expect(returnToOf(buildLoginHref(invite))).toBe(u.pathname + u.search + u.hash);
  });
});
