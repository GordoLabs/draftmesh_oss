import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createShelf } from "../../src/engine/shelf";
import type { DeployError, SecretBox } from "../../src/shared/internal";
import { TRACKER, TRACKER_FILE } from "../main/fakes";

const SHA = "b".repeat(40);
const INPUT = { repository: "example-org/tracker", branch: "main", token: "fake-repository-token" };
const box: SecretBox = {
  available: () => true,
  encrypt: (plain) => Buffer.from(Buffer.from(plain).toString("hex")),
  decrypt: (sealed) => Buffer.from(sealed.toString(), "hex").toString(),
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "shelf-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A GitHub whose every repository has `file` as its deployer.json; null for none. */
function open(file: unknown = TRACKER_FILE) {
  const asked: string[] = [];
  const github = { file, sha: SHA };
  const fetchFn = (async (url: string) => {
    asked.push(url);
    if (!url.includes("/contents/")) return Response.json({ object: { sha: github.sha } });
    return github.file === null ? new Response("{}", { status: 404 }) : new Response(typeof github.file === "string" ? github.file : JSON.stringify(github.file));
  }) as unknown as typeof fetch;
  return { asked, github, shelf: createShelf({ dir: join(dir, "products"), box, fetchFn, now: () => new Date("2026-01-02T03:04:05.000Z") }) };
}
const failure = async (work: Promise<unknown>): Promise<string> => {
  const error = await work.then(() => null, (e: unknown) => e) as DeployError | null;
  return error ? JSON.stringify(error.user) : "";
};
const files = (): string[] => { try { return readdirSync(join(dir, "products")); } catch { return []; } };

it("reads the settings file at the newest commit, and knows the product after a restart", async () => {
  const { shelf, asked } = open();
  expect(shelf.products()).toEqual([]);
  expect(await shelf.add(INPUT)).toEqual(TRACKER);
  expect(asked.at(-1)).toBe(`https://api.github.com/repos/example-org/tracker/contents/deployer.json?ref=${SHA}`);
  const again = open(null).shelf;
  expect(again.products()).toEqual([TRACKER]);
  expect(again.source("tracker")!.release()).toMatchObject({ repository: "https://github.com/example-org/tracker", commit: SHA, token: INPUT.token, definition: TRACKER });
  expect(again.source("draftmesh")).toBeNull();
  again.remove("tracker");
  expect(files()).toEqual([]);
});

it("adds a product once, and nothing of a repository it cannot use", async () => {
  const { shelf, github } = open(null);
  expect(await failure(shelf.add(INPUT))).toContain("deployer.json");
  github.file = { ...TRACKER_FILE, health: "no path" };
  expect(await failure(shelf.add(INPUT))).toContain("health");
  expect(files()).toEqual([]);
  github.file = TRACKER_FILE;
  await shelf.add(INPUT);
  expect(await failure(shelf.add({ ...INPUT, repository: "someone/fork" }))).toContain("here already");
  expect(files()).toHaveLength(1);
});

it("keeps the last good settings while the newest are broken, and never lets the product turn into another", async () => {
  const { shelf, github } = open();
  await shelf.add(INPUT);
  const source = shelf.source("tracker")!;
  for (const [i, file] of ["{", { ...TRACKER_FILE, id: "other" }].entries()) {
    Object.assign(github, { file, sha: String(i).repeat(40) });
    await source.check();
    expect(source.view().problem).not.toBeNull();
    expect(shelf.products()).toEqual([TRACKER]);
    expect(source.release().commit).toBe(SHA);
  }
});
