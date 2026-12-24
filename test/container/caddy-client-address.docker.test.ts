// The Caddyfile behind Cloudflare's proxy: who may say what a visitor's address is.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerAvailable } from "../helpers/docker.js";

const docker = await dockerAvailable();
const run = async (...args: string[]): Promise<string> => (await promisify(execFile)("docker", args)).stdout.trim();
const root = new URL("../../", import.meta.url);

describe.skipIf(!docker)("the visitor address Caddy passes on", () => {
  const id = `dm-caddy-${process.pid}`;
  const names = ["draftmesh", "edge", "stranger", "front"];
  let dir = "";

  beforeAll(async () => {
    const compose = await readFile(new URL("docker-compose.yml", root), "utf8");
    const image = /image: (caddy:\S+)/.exec(compose)![1]!;
    dir = await mkdtemp(join(tmpdir(), "dm-caddy-"));
    await run("network", "create", id);
    const start = (name: string, ...args: string[]) => run("run", "-d", "--rm", "--name", `${id}-${name}`, "--network", id, "--network-alias", name, ...args);
    await writeFile(join(dir, "echo"), ":4400\nrespond \"{header.X-Forwarded-For}\"\n", { mode: 0o644 });
    await start("draftmesh", "-v", `${join(dir, "echo")}:/etc/caddy/Caddyfile:ro`, image);
    for (const name of ["edge", "stranger"]) await start(name, "--entrypoint", "sleep", image, "600");
    const edge = await run("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", `${id}-edge`);
    // The shipped file, with the edge container standing in for one of Cloudflare's ranges.
    const shipped = await readFile(new URL("Caddyfile", root), "utf8");
    expect(shipped).toContain("173.245.48.0/20");
    await writeFile(join(dir, "front"), shipped.replace("173.245.48.0/20", `${edge}/32`), { mode: 0o644 });
    await start("front", "-e", "DRAFTMESH_DOMAIN=http://front", "-v", `${join(dir, "front")}:/etc/caddy/Caddyfile:ro`, image);
  }, 120_000);

  afterAll(async () => {
    await run("rm", "-f", ...names.map((name) => `${id}-${name}`)).catch(() => "");
    await run("network", "rm", id).catch(() => "");
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  const ask = (from: string, ...headers: string[]): Promise<string> =>
    run("exec", `${id}-${from}`, "wget", "-qO-", ...headers.flatMap((h) => ["--header", h]), "http://front/");
  const addressOf = (name: string) => run("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", `${id}-${name}`);

  it("is the one Cloudflare names, without what the visitor wrote", async () => {
    await expect.poll(() => ask("edge").catch(() => ""), { timeout: 20_000 }).not.toBe("");
    expect(await ask("edge", "CF-Connecting-IP: 198.51.100.7", "X-Forwarded-For: 192.0.2.1, 198.51.100.7")).toBe("198.51.100.7");
    expect(await ask("edge", "CF-Connecting-IP: 2001:db8::7")).toBe("2001:db8::7");
  });

  it("is the visitor's own when they did not come through Cloudflare, whatever they claim", async () => {
    const own = await addressOf("stranger");
    expect(await ask("stranger", "CF-Connecting-IP: 198.51.100.7", "X-Forwarded-For: 198.51.100.7")).toBe(own);
    expect(await ask("stranger")).toBe(own);
  });
});
