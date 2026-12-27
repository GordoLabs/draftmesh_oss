import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiOf, createSource, InvalidSource, parseRepository, type SourceOptions } from "../../src/engine/source";
import type { DeployError, SecretBox } from "../../src/shared/internal";

const PUBLIC = { repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main" };
const BUNDLED = "a".repeat(40);
const NEWEST = "b".repeat(40);
const TOKEN = "fake-repository-token";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "source-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const box = (available = true): SecretBox => ({
  available: () => available,
  encrypt: (plain) => Buffer.from(`sealed:${Buffer.from(plain).toString("hex")}`),
  decrypt: (sealed) => Buffer.from(sealed.toString().slice(7), "hex").toString(),
});

type Answer = { status: number; body?: unknown } | Error;
function open(over: Partial<SourceOptions> = {}, answer: Answer = { status: 200, body: { object: { sha: NEWEST } } }) {
  const requests: { url: string; authorization: string | null }[] = [];
  const reply = { now: answer };
  const fetchFn = (async (url: string, init: RequestInit) => {
    requests.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (reply.now instanceof Error) throw reply.now;
    const { status, body } = reply.now;
    return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof fetch;
  const source = createSource({
    path: join(dir, "source.json"), box: box(), fetchFn, now: () => new Date("2026-01-02T03:04:05.000Z"), standard: PUBLIC, defaults: { ...PUBLIC, commit: BUNDLED }, ...over,
  });
  return { source, requests, reply };
}

const failure = async (work: Promise<unknown>): Promise<string> => {
  const error = await work.then(() => null, (e: unknown) => e) as DeployError | null;
  return error ? `${error.user.title} ${error.user.hint}` : "";
};

describe("parseRepository", () => {
  it.each([
    ["GordoLabs/draftmesh_oss", PUBLIC.repository],
    ["https://github.com/GordoLabs/draftmesh_oss.git", PUBLIC.repository],
    [" https://www.github.com/GordoLabs/draftmesh_oss/ ", PUBLIC.repository],
    ["github.example.com/team/draftmesh", "https://github.example.com/team/draftmesh"],
    ["https://GitHub.Example.com:8443/Team/docs", "https://github.example.com:8443/Team/docs"],
  ])("reads %s", (text, expected) => expect(parseRepository(text)).toBe(expected));

  it.each([
    "", "draftmesh", "http://github.example.com/team/draftmesh", "git@github.com:team/draftmesh", "https://github.com/team", "https://github.com/a/b/tree/main",
    "https://user:secret@github.com/a/b", "a/b#c", "a/b c", "../b", "localhost/a/b", "https://127.0.0.1/a/b", "a/b'; reboot #",
  ])("refuses %j", (text) => expect(parseRepository(text)).toBeNull());
});

it("knows where each GitHub has its API", () => {
  expect(apiOf(PUBLIC.repository)).toBe("https://api.github.com/repos/GordoLabs/draftmesh_oss");
  expect(apiOf("https://github.example.com/a/b")).toBe("https://github.example.com/api/v3/repos/a/b");
  expect(apiOf("https://team.ghe.com/a/b")).toBe("https://api.team.ghe.com/repos/a/b");
});

describe("the source", () => {
  it("is the public main branch, at the commit it came with until the branch was read", async () => {
    const { source, requests, reply } = open({}, new Error("offline"));
    expect(source.view()).toEqual({ ...PUBLIC, isDefault: true, token: "none", commit: BUNDLED, checkedAt: null, problem: null });
    await source.check();
    expect(source.release()).toEqual({ ...PUBLIC, commit: BUNDLED });
    expect(source.view().problem?.title).toBe("Could not reach github.com.");
    reply.now = { status: 200, body: { object: { sha: NEWEST } } };
    await source.check();
    expect(source.view()).toMatchObject({ commit: NEWEST, checkedAt: "2026-01-02T03:04:05.000Z", problem: null });
    expect(requests).toContainEqual({ url: "https://api.github.com/repos/GordoLabs/draftmesh_oss/git/ref/heads/main", authorization: null });
    // The next start knows it without asking.
    expect(open({}, new Error("offline")).source.latest().commit).toBe(NEWEST);
  });

  it("has nothing to install without a commit", () => {
    const { source } = open({ defaults: { ...PUBLIC, commit: "0".repeat(40) } });
    expect(source.latest().commit).toBeNull();
    expect(() => source.release()).toThrow("has not been read yet");
  });

  it("reads a private repository on GitHub Enterprise, and keeps the token encrypted", async () => {
    const { source, requests } = open();
    await source.save({ repository: "https://github.example.com/team/draftmesh.git", branch: "release/2", token: ` ${TOKEN} ` });
    expect(requests).toEqual([{ url: "https://github.example.com/api/v3/repos/team/draftmesh/git/ref/heads/release/2", authorization: `Bearer ${TOKEN}` }]);
    expect(source.view()).toMatchObject({ repository: "https://github.example.com/team/draftmesh", branch: "release/2", isDefault: false, token: "saved" });
    expect(JSON.stringify(source.view())).not.toContain(TOKEN);
    expect(readFileSync(join(dir, "source.json"), "utf8")).not.toContain(TOKEN);
    if (process.platform !== "win32") expect(statSync(join(dir, "source.json")).mode & 0o777).toBe(0o600);
    expect(open().source.release()).toMatchObject({ commit: NEWEST, token: TOKEN });
  });

  it("never sends a token to another repository", async () => {
    const { source, requests } = open();
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    await source.save({ repository: "team/one", branch: "next" });
    await source.save({ repository: "https://github.example.com/team/one", branch: "main" });
    expect(requests.map((r) => r.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, null]);
    expect(source.view().token).toBe("none");
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    await source.save({ repository: "team/one", branch: "main", token: "" });
    expect(source.release()).not.toHaveProperty("token");
  });

  it("asks for the token again when it could not be kept", async () => {
    const { source } = open({ box: box(false) });
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    expect(source.release().token).toBe(TOKEN);
    const next = open({ box: box(false) });
    expect(next.source.view().token).toBe("missing");
    expect(() => next.source.release()).toThrow("not here any more");
    await next.source.check();
    expect(next.source.view().problem?.title).toContain("not here any more");
    expect(next.requests).toEqual([]);
    await expect(next.source.save({ repository: "team/one", branch: "main" })).rejects.toMatchObject({ fields: { token: "Enter the access token again." } });
  });

  it.each<[string, Answer, RegExp]>([
    ["no such branch", { status: 404 }, /no branch "main".*private/],
    ["a refused token", { status: 401 }, /did not accept the access token/],
    ["too many requests", { status: 403 }, /too many requests/],
    ["something that is not GitHub", { status: 200, body: "<html>" }, /did not answer as GitHub does/],
    ["no answer", new Error(`request with ${TOKEN} failed`), /Could not reach github\.com/],
  ])("saves nothing after %s", async (_case, answer, message) => {
    const { source } = open({}, answer);
    const text = await failure(source.save({ repository: "team/one", branch: "main" }));
    expect(text).toMatch(message);
    expect(text).not.toContain(TOKEN);
    expect(source.view()).toMatchObject({ ...PUBLIC, commit: BUNDLED });
  });

  it("names the fields that are wrong, and asks nobody", async () => {
    const { source, requests } = open();
    const error = await source.save({ repository: "nothing", branch: "a..b", token: "two words" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidSource);
    expect(Object.keys((error as InvalidSource).fields).sort()).toEqual(["branch", "repository", "token"]);
    expect(requests).toEqual([]);
  });

  it("can tell whether a commit holds the Deployer", async () => {
    const { source, requests, reply } = open({}, { status: 200, body: "FROM node AS build\nFROM node AS deployer\n" });
    const release = { ...PUBLIC, commit: NEWEST };
    expect(await source.hasDeployer(release)).toBe(true);
    expect(requests[0]!.url).toBe(`https://api.github.com/repos/GordoLabs/draftmesh_oss/contents/Dockerfile?ref=${NEWEST}`);
    reply.now = { status: 200, body: "FROM node AS build\nFROM node AS runtime\n" };
    expect(await source.hasDeployer(release)).toBe(false);
    reply.now = { status: 403 };
    expect(await source.hasDeployer(release)).toBeNull();
    reply.now = new Error("offline");
    expect(await source.hasDeployer(release)).toBeNull();
  });
});
