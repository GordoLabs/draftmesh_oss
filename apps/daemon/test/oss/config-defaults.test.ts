// p7 E1: the provider defaults from the bind, and builtin on a non-loopback bind accepts an http origin
// whose hostname is loopback (the container case: port 4400 published to the host).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOssConfig } from "../../src/oss/config.js";
import { ConfigError } from "../../src/oss/types.js";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "dm-config-defaults-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function refusal(env: NodeJS.ProcessEnv): Promise<ConfigError> {
  const err = await loadOssConfig({ cwd, env }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConfigError);
  return err as ConfigError;
}

describe("default provider from the bind", () => {
  it("no env, no file → none on 127.0.0.1", async () => {
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.auth.provider).toBe("none");
    expect(cfg.server.bind).toBe("127.0.0.1");
  });

  it("a non-loopback bind with an accepted origin defaults to builtin", async () => {
    for (const origin of ["http://localhost:4400", "http://127.0.0.1:4400", "http://[::1]:4400", "https://docs.example.com"]) {
      const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: origin } });
      expect(cfg.auth.provider).toBe("builtin");
      expect(cfg.server.bind).toBe("0.0.0.0");
    }
  });

  it("explicit builtin on loopback needs no origin", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_BIND: "127.0.0.1", DRAFTMESH_AUTH_PROVIDER: "builtin" } });
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.server.publicOrigin).toBeNull();
  });

  it("the container env exactly as the Dockerfile sets it → builtin", async () => {
    const data = path.join(cwd, "data");
    const cfg = await loadOssConfig({
      cwd,
      env: {
        DRAFTMESH_BIND: "0.0.0.0",
        DRAFTMESH_PORT: "4400",
        DRAFTMESH_PUBLIC_ORIGIN: "http://localhost:4400",
        DRAFTMESH_STORE: `file:${data}`,
      },
    });
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.server).toMatchObject({ bind: "0.0.0.0", port: 4400, publicOrigin: "http://localhost:4400" });
    expect(cfg.workspaces[0]!.store).toBe(`file:${data}`);
  });
});

describe("refusals that stay", () => {
  it("a defaulted builtin with no origin names both accepted forms", async () => {
    const err = await refusal({ DRAFTMESH_BIND: "0.0.0.0" });
    expect(err.message).toBe(
      "server.bind 0.0.0.0 is not a loopback address, so auth.provider builtin needs a publicOrigin that is https (such as https://docs.example.com) or http on this computer (such as http://localhost:4400); set DRAFTMESH_PUBLIC_ORIGIN.",
    );
    expect(err.message).toContain("https");
    expect(err.message).toContain("http://localhost:4400");
  });

  it("http on a LAN address or a lookalike hostname", async () => {
    for (const origin of ["http://192.168.1.5:4400", "http://localhost.example.com:4400", "http://docs.example.com"]) {
      const err = await refusal({ DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: origin });
      expect(err.message).toContain("auth.provider builtin needs a publicOrigin");
    }
  });

  it("an explicit none is never exposed, even with a loopback http origin", async () => {
    const err = await refusal({ DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "none", DRAFTMESH_PUBLIC_ORIGIN: "http://localhost:4400" });
    expect(err.message).toContain("auth.provider none has no sign-in");
  });

  it("auth.provider none in the config file still refuses a non-loopback bind", async () => {
    await writeFile(path.join(cwd, "draftmesh.config.yml"), "auth: { provider: none }\n", "utf8");
    const err = await refusal({ DRAFTMESH_BIND: "0.0.0.0" });
    expect(err.message).toContain("auth.provider none has no sign-in");
  });

  it("oidc / workos are not relaxed: an http loopback origin is still refused", async () => {
    const oidc = await refusal({
      DRAFTMESH_BIND: "0.0.0.0",
      DRAFTMESH_AUTH_PROVIDER: "oidc",
      DRAFTMESH_OIDC_ISSUER: "https://idp.example.com",
      DRAFTMESH_OIDC_CLIENT_ID: "cid",
      DRAFTMESH_OIDC_CLIENT_SECRET: "x",
      DRAFTMESH_PUBLIC_ORIGIN: "http://localhost:4400",
    });
    expect(oidc.message).toContain("auth.provider oidc needs an https server.publicOrigin");
  });
});
