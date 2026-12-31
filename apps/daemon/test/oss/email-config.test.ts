import { describe, expect, it } from "vitest";
import { parseEmailConfig } from "../../src/oss/email-config.js";

const BASE = { host: "smtp.example.com", from: "docs@example.com" };
const refusal = (file: Record<string, unknown>, env: Record<string, string> = {}): string => {
  try {
    parseEmailConfig(file, env);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("accepted");
};

describe("email config", () => {
  it("is absent when nothing is set, and empty variables count as unset", () => {
    expect(parseEmailConfig({}, { DRAFTMESH_EMAIL_HOST: "" })).toBeUndefined();
  });

  it("defaults to STARTTLS on 587; the port follows the security", () => {
    expect(parseEmailConfig(BASE, {})).toEqual({
      host: "smtp.example.com", port: 587, security: "starttls", username: null, password: null,
      from: { name: "DraftMesh", address: "docs@example.com" },
    });
    expect(parseEmailConfig({ ...BASE, security: "tls" }, {})!.port).toBe(465);
    expect(parseEmailConfig({ ...BASE, security: "none" }, {})!.port).toBe(25);
    expect(parseEmailConfig(BASE, { DRAFTMESH_EMAIL_PORT: "2525" })!.port).toBe(2525);
  });

  it("reads a sender with a name", () => {
    expect(parseEmailConfig({ ...BASE, from: '"Docs, Inc" <docs@example.com>' }, {})!.from).toEqual({ name: "Docs, Inc", address: "docs@example.com" });
  });

  it("names what is missing or wrong, and never the password", () => {
    expect(refusal({ host: "smtp.example.com" })).toContain("email.from (or DRAFTMESH_EMAIL_FROM) is required");
    expect(refusal({ from: BASE.from })).toContain("email.host");
    expect(refusal({ ...BASE, hots: "x" })).toContain('Unknown config key "email.hots"');
    expect(refusal({ ...BASE, host: "smtp://smtp.example.com" })).toContain("without smtp://");
    expect(refusal({ ...BASE, port: 0 })).toContain("email.port");
    expect(refusal({ ...BASE, security: "ssl" })).toContain("starttls, tls or none");
    for (const from of ["docs", "a@example.com, b@example.com", "Docs <docs>"]) expect(refusal({ ...BASE, from })).toContain("email.from");
    expect(refusal({ ...BASE, from: "a@example.com\nBcc: b@example.com" })).toContain("email.from");
    expect(refusal({ ...BASE, password: "hunter2" })).toContain("set both or neither");
    expect(refusal({ ...BASE, password: "hunter2" })).not.toContain("hunter2");
    const plain = refusal({ ...BASE, username: "u", password: "hunter2", security: "none" });
    expect(plain).toContain("unencrypted");
    expect(plain).not.toContain("hunter2");
    expect(parseEmailConfig({ ...BASE, host: "localhost", username: "u", password: "p", security: "none" }, {})!.password).toBe("p");
  });
});
