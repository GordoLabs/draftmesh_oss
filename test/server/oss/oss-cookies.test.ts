import { describe, expect, it } from "vitest";
import { cookiePolicyFor } from "@draftmesh/server/auth/oss-cookies";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345-_abcdefghi"; // 43 chars, base64url
const CSRF = "csrf_value-0123456789";

function attrs(cookie: string): string[] {
  return cookie.split(";").map((s) => s.trim());
}

describe("cookiePolicyFor — names and Secure follow the public origin's scheme", () => {
  it("https → __Host- names, Secure", () => {
    const p = cookiePolicyFor("https://docs.example.com");
    expect(p.sessionName).toBe("__Host-dm_session");
    expect(p.csrfName).toBe("__Host-dm_csrf");
    expect(p.secure).toBe(true);
    expect(attrs(p.serializeSession(TOKEN, 60))).toContain("Secure");
    expect(attrs(p.serializeCsrf(CSRF, 60))).toContain("Secure");
  });

  it("http → un-prefixed names, no Secure", () => {
    const p = cookiePolicyFor("http://127.0.0.1:4400");
    expect(p.sessionName).toBe("dm_session");
    expect(p.csrfName).toBe("dm_csrf");
    expect(p.secure).toBe(false);
    expect(attrs(p.serializeSession(TOKEN, 60))).not.toContain("Secure");
    expect(attrs(p.serializeCsrf(CSRF, 60))).not.toContain("Secure");
  });
});

describe("serialization attributes", () => {
  for (const origin of ["https://docs.example.com", "http://localhost:4400"]) {
    const p = cookiePolicyFor(origin);

    it(`${origin}: session cookie is HttpOnly, SameSite=Lax, Path=/, Max-Age, no Domain`, () => {
      const c = p.serializeSession(TOKEN, 3600);
      const a = attrs(c);
      expect(a[0]).toBe(`${p.sessionName}=${TOKEN}`);
      expect(a).toContain("HttpOnly");
      expect(a).toContain("SameSite=Lax");
      expect(a).toContain("Path=/");
      expect(a).toContain("Max-Age=3600");
      expect(c.toLowerCase()).not.toContain("domain");
    });

    it(`${origin}: csrf cookie is NOT HttpOnly, SameSite=Strict, Path=/, no Domain`, () => {
      const c = p.serializeCsrf(CSRF, 3600);
      const a = attrs(c);
      expect(a[0]).toBe(`${p.csrfName}=${CSRF}`);
      expect(a).not.toContain("HttpOnly");
      expect(a).toContain("SameSite=Strict");
      expect(a).toContain("Path=/");
      expect(a).toContain("Max-Age=3600");
      expect(c.toLowerCase()).not.toContain("domain");
    });

    it(`${origin}: clear() expires both with Max-Age=0`, () => {
      const cleared = p.clear();
      expect(cleared).toHaveLength(2);
      const [session, csrf] = cleared as [string, string];
      expect(session.startsWith(`${p.sessionName}=;`)).toBe(true);
      expect(csrf.startsWith(`${p.csrfName}=;`)).toBe(true);
      for (const c of cleared) {
        expect(attrs(c)).toContain("Max-Age=0");
        expect(attrs(c)).toContain("Path=/");
        expect(c.toLowerCase()).not.toContain("domain");
        if (p.secure) expect(attrs(c)).toContain("Secure");
      }
      expect(attrs(session)).toContain("HttpOnly");
    });
  }
});

describe("read", () => {
  const https = cookiePolicyFor("https://docs.example.com");
  const http = cookiePolicyFor("http://127.0.0.1:4400");

  it("reads both values (happy path, surrounding whitespace and other cookies ignored)", () => {
    const header = `theme=dark;  __Host-dm_session=${TOKEN} ; __Host-dm_csrf=${CSRF}; other=1`;
    expect(https.read(header)).toEqual({ session: TOKEN, csrf: CSRF });
    expect(http.read(`dm_session=${TOKEN}; dm_csrf=${CSRF}`)).toEqual({ session: TOKEN, csrf: CSRF });
  });

  it("missing header / missing cookie → null", () => {
    expect(https.read(undefined)).toEqual({ session: null, csrf: null });
    expect(https.read("")).toEqual({ session: null, csrf: null });
    expect(https.read("theme=dark")).toEqual({ session: null, csrf: null });
    expect(https.read(`__Host-dm_session=${TOKEN}`)).toEqual({ session: TOKEN, csrf: null });
  });

  it("a duplicated name → that cookie is null (even when both values are valid)", () => {
    const header = `__Host-dm_session=${TOKEN}; __Host-dm_csrf=${CSRF}; __Host-dm_session=${TOKEN}`;
    expect(https.read(header)).toEqual({ session: null, csrf: CSRF });
    const other = `dm_csrf=${CSRF}; dm_session=${TOKEN}; dm_csrf=${CSRF}x`;
    expect(http.read(other)).toEqual({ session: TOKEN, csrf: null });
  });

  it("joins an array header with '; '", () => {
    expect(https.read([`__Host-dm_session=${TOKEN}`, `__Host-dm_csrf=${CSRF}`])).toEqual({ session: TOKEN, csrf: CSRF });
    // A duplicate split across array entries is still a duplicate.
    expect(https.read([`__Host-dm_session=${TOKEN}`, `__Host-dm_session=${TOKEN}`])).toEqual({ session: null, csrf: null });
  });

  it("malformed values → null", () => {
    for (const v of ["", "short", "a".repeat(15), "a".repeat(129), "has space in it here", "abc.def.ghi.jkl.mno", `"${TOKEN}"`, `${TOKEN}=`, "%41%42%43%44%45%46%47%48%49"]) {
      expect(https.read(`__Host-dm_session=${v}`).session).toBeNull();
    }
    expect(https.read(`__Host-dm_session=${"a".repeat(16)}`).session).toBe("a".repeat(16));
    expect(https.read(`__Host-dm_session=${"a".repeat(128)}`).session).toBe("a".repeat(128));
  });

  it("reads only this policy's names", () => {
    expect(http.read(`__Host-dm_session=${TOKEN}; __Host-dm_csrf=${CSRF}`)).toEqual({ session: null, csrf: null });
    expect(https.read(`dm_session=${TOKEN}; dm_csrf=${CSRF}`)).toEqual({ session: null, csrf: null });
    // The other scheme's names never count toward a duplicate either.
    expect(http.read(`__Host-dm_session=${TOKEN}; dm_session=${TOKEN}`)).toEqual({ session: TOKEN, csrf: null });
  });
});
