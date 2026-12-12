import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createStoreRegistry,
  maskStoreUrl,
  parseStoreUrl,
  resolveStoreTemplate,
  tempStoreBase,
  StoreUnavailableError,
  StoreUrlError,
} from "../../src/oss/store-url.js";

const BASE = path.resolve("/srv/draftmesh");
const AUTHOR = { name: "Tester", email: "tester@example.com" };

describe("parseStoreUrl", () => {
  it.each([
    ["temp:", { scheme: "temp", raw: "temp:", label: null }],
    ["temp:scratch-1", { scheme: "temp", raw: "temp:scratch-1", label: "scratch-1" }],
    ["file:./docs", { scheme: "file", raw: "file:./docs", path: path.resolve(BASE, "docs") }],
    ["file:docs/team", { scheme: "file", raw: "file:docs/team", path: path.resolve(BASE, "docs/team") }],
    ["file:///abs/x", { scheme: "file", raw: "file:///abs/x", path: path.resolve("/abs/x") }],
    ["s3://my-bucket", { scheme: "s3", raw: "s3://my-bucket", bucket: "my-bucket", prefix: "" }],
    ["s3://my.bucket/a/b/", { scheme: "s3", raw: "s3://my.bucket/a/b/", bucket: "my.bucket", prefix: "a/b" }],
    ["github:acme/handbook", { scheme: "github", raw: "github:acme/handbook", owner: "acme", repo: "handbook", ref: null, dir: "" }],
    [
      "github:acme/handbook/docs/eng#release-1",
      { scheme: "github", raw: "github:acme/handbook/docs/eng#release-1", owner: "acme", repo: "handbook", ref: "release-1", dir: "docs/eng" },
    ],
    [
      "postgres://u:p@db.example.com:5432/dm",
      { scheme: "postgres", raw: "postgres://u:p@db.example.com:5432/dm", url: "postgres://u:p@db.example.com:5432/dm" },
    ],
    ["postgresql://db/dm", { scheme: "postgres", raw: "postgresql://db/dm", url: "postgresql://db/dm" }],
  ])("parses %s", (raw, expected) => {
    expect(parseStoreUrl(raw, BASE)).toEqual(expected);
  });

  it.each([
    "",
    "   ",
    "temp:UPPER",
    "temp:has space",
    `temp:${"a".repeat(41)}`,
    "file:",
    "file://relative/path",
    "s3://",
    "s3://AB",
    "s3://bad..bucket",
    "s3://b/../x",
    "github:acme",
    "github:acme/",
    "github:/repo",
    "github:acme/repo#",
    "github:acme/repo/../x",
    "postgres://",
    "temp:/",
    "temp:/../x",
    "temp:/a/./b",
    "github://o/r?tokenEnv=lower",
    "github://o/r?apiUrl=http://evil.example",
    "github://o/r?apiUrl=https://u:p@ghe.example/api/v3",
    "github://o/r?bogus=1",
    "github://o/r?tokenEnv=A&tokenEnv=B",
    "s3://bk1/p?bogus=1",
    "s3://bk1/p?mirror=yes",
    "s3://bk1/p?region=EU_WEST",
    "s3://bk1/p?endpoint=ftp://x",
    "s3://{id}",
    "s3://bk1/ws-{id}",
    "github://o/r#{id}",
    "postgres://h/db?encryption=kms",
    "postgres://h/db?encryption=aes",
    "postgres://h/db?kmsKeyArn=arn:x",
    "postgres://h/db?encryption=local&encryption=none",
    "postgres://h/{id}",
    "postgres:?sslmode=require",
    "postgresql:",
    "file:./ws-{id}",
    "temp:{id}",
    "http://example.com",
    "memory:",
    "./docs",
  ])("refuses %j with StoreUrlError listing the accepted forms", (raw) => {
    let err: unknown;
    try {
      parseStoreUrl(raw, BASE);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreUrlError);
    expect((err as StoreUrlError).code).toBe("store_url_invalid");
    expect((err as Error).message).toContain("temp:");
    expect((err as Error).message).toContain("github:<owner>/<repo>");
  });

  it("never echoes a postgres password in an error", () => {
    const raw = "postgres://alice:s3cr3t-pw@:bad:port/db";
    let err: unknown;
    try {
      parseStoreUrl(raw, BASE);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreUrlError);
    const msg = (err as Error).message;
    expect(msg).not.toContain("s3cr3t-pw");
    expect(msg).toContain("alice:***@");
  });

  it("masks a password that itself contains @ and /", () => {
    const masked = maskStoreUrl("postgresql://bob:p@ss/w0rd@db.example.com/dm");
    expect(masked).toBe("postgresql://bob:***@db.example.com/dm");
    expect(maskStoreUrl("temp:")).toBe("temp:");
    expect(maskStoreUrl("postgres://db/dm")).toBe("postgres://db/dm");
    expect(maskStoreUrl("postgres:/alice:secret@db/dm")).toBe("postgres:/alice:***@db/dm");
    expect(maskStoreUrl("postgresql:alice:secret@db")).toBe("postgresql:alice:***@db");
  });

  it.each(["postgres:/alice:secret@db/dm", "postgresql:alice:secret@db", "alice:secret@db"])(
    "does not leak the password of the malformed %s",
    (raw) => {
      let msg = "";
      try {
        parseStoreUrl(raw, BASE);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("is not valid");
      expect(msg).not.toContain("secret");
    },
  );

  it.each([
    ["postgres://db.internal/dm?password=hunter2&encryption=locl", "hunter2"],
    ["postgres://app:pw@h/dm?password=hunter2&sslmode=%zz", "hunter2"],
    ["postgres://h/dm?sslpassword=hunter2&encryption=kms", "hunter2"],
    ["postgresql://h/dm?password=hunter2&encryption=none&encryption=local", "hunter2"],
  ])("never echoes a libpq secret from the query of %s", (raw, secret) => {
    let msg = "";
    try {
      parseStoreUrl(raw, BASE);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("is not valid");
    expect(msg).not.toContain(secret);
    expect(msg).not.toContain(":pw@");
    expect(maskStoreUrl(raw)).not.toContain(secret);
  });

  it("parses Phase 3 forms", () => {
    expect(parseStoreUrl("temp:/notes/a", BASE)).toEqual({
      scheme: "temp", raw: "temp:/notes/a", label: null, path: path.join(tempStoreBase(), "notes/a"),
    });
    expect(parseStoreUrl("github://o/r", BASE)).toEqual({ scheme: "github", raw: "github://o/r", owner: "o", repo: "r", ref: null, dir: "" });
    expect(parseStoreUrl("github://o/r/docs/sub#main", BASE)).toMatchObject({ owner: "o", repo: "r", ref: "main", dir: "docs/sub" });
    expect(parseStoreUrl("github:o/r#main?tokenEnv=GH_TOKEN_2", BASE)).toMatchObject({ ref: "main", dir: "", tokenEnv: "GH_TOKEN_2" });
    expect(parseStoreUrl("github://o/r/dir#main?tokenEnv=X", BASE)).toMatchObject({ ref: "main", dir: "dir", tokenEnv: "X" });
    expect(parseStoreUrl("github://o/r/dir?tokenEnv=X#main", BASE)).toMatchObject({ ref: "main", dir: "dir", tokenEnv: "X" });
    expect(parseStoreUrl("github://o/r?apiUrl=http://127.0.0.1:9", BASE)).toMatchObject({ apiUrl: "http://127.0.0.1:9" });
    expect(parseStoreUrl("github://o/r?apiUrl=https://ghe.example/api/v3", BASE)).toMatchObject({ apiUrl: "https://ghe.example/api/v3" });
    expect(parseStoreUrl("s3://bk1/p?mirror=true&region=eu-west-1", BASE)).toEqual({
      scheme: "s3", raw: "s3://bk1/p?mirror=true&region=eu-west-1", bucket: "bk1", prefix: "p", mirror: true, region: "eu-west-1",
    });
    expect(parseStoreUrl("s3://bk1?endpoint=http://minio:9000&forcePathStyle=false", BASE)).toMatchObject({
      bucket: "bk1", prefix: "", endpoint: "http://minio:9000", forcePathStyle: false,
    });
    expect(parseStoreUrl("postgres://u:pw@h/db?encryption=local", BASE)).toEqual({
      scheme: "postgres", raw: "postgres://u:pw@h/db?encryption=local", url: "postgres://u:pw@h/db", encryption: "local",
    });
    expect(parseStoreUrl("postgres://h/db?sslmode=require&encryption=kms&kmsKeyArn=arn%3Aaws%3Akms%3Ax", BASE)).toMatchObject({
      url: "postgres://h/db?sslmode=require", encryption: "kms", kmsKeyArn: "arn:aws:kms:x",
    });
    expect(parseStoreUrl("postgres:", BASE)).toEqual({ scheme: "postgres", raw: "postgres:", url: "", fromEnv: true });
    expect(parseStoreUrl("postgres:?encryption=local", BASE)).toMatchObject({ url: "", fromEnv: true, encryption: "local" });
  });

  it("accepts {id} as a whole segment of a folder path, s3 prefix or github dir", () => {
    expect(parseStoreUrl("file:./ws/{id}", BASE)).toMatchObject({ path: path.resolve(BASE, "ws/{id}") });
    expect(parseStoreUrl("file:./.draftmesh/workspaces/{id}", BASE)).toMatchObject({ scheme: "file" });
    expect(parseStoreUrl("temp:/ws/{id}", BASE)).toMatchObject({ scheme: "temp" });
    expect(parseStoreUrl("s3://bk1/p/{id}", BASE)).toMatchObject({ prefix: "p/{id}" });
    expect(parseStoreUrl("github://o/r/d/{id}#main", BASE)).toMatchObject({ dir: "d/{id}" });
  });

  it("resolveStoreTemplate substitutes every {id} and refuses a bad id", () => {
    expect(resolveStoreTemplate("file:./ws/{id}/x/{id}", "01ABC")).toBe("file:./ws/01ABC/x/01ABC");
    expect(resolveStoreTemplate("temp:", "01ABC")).toBe("temp:");
    for (const bad of ["../x", "", "a/b", "a.b", "x".repeat(65)]) {
      expect(() => resolveStoreTemplate("file:./ws/{id}", bad)).toThrow(StoreUrlError);
    }
  });

  it("refuses an s3 endpoint carrying credentials without echoing them", () => {
    let msg = "";
    try {
      parseStoreUrl("s3://bk1/p?endpoint=http://user:pw@minio:9000", BASE);
    } catch (e) {
      expect(e).toBeInstanceOf(StoreUrlError);
      msg = (e as Error).message;
    }
    expect(msg).toContain("endpoint");
    expect(msg).not.toContain("pw");
  });

  it("keeps the masked form free of the password for a valid-looking URL too", () => {
    expect(maskStoreUrl("postgres://u:pw@db/dm")).toBe("postgres://u:***@db/dm");
  });
});

describe("createStoreRegistry", () => {
  const registry = () => createStoreRegistry({ baseDir: BASE, installId: "inst_1" });

  it("gives a working temp: backend", async () => {
    const reg = registry();
    const backend = await reg.backendFor({ id: "ws1", name: "Handbook", store: "temp:" });
    expect(await backend.head()).toBeNull();
    const id = await backend.commit({ files: { "a.md": "hello" }, message: "first", author: AUTHOR });
    expect(await backend.head()).toBe(id);
    expect(await backend.snapshot(id)).toEqual({ "a.md": "hello" });
    await reg.close();
  });

  it("caches by workspace id, including concurrent calls", async () => {
    const reg = registry();
    const ws = { id: "ws1", name: "Handbook", store: "temp:" };
    const [a, b] = await Promise.all([reg.backendFor(ws), reg.backendFor(ws)]);
    expect(a).toBe(b);
    expect(await reg.backendFor(ws)).toBe(a);
  });

  it("isolates two workspace ids", async () => {
    const reg = registry();
    const one = await reg.backendFor({ id: "ws1", name: "One", store: "temp:" });
    const two = await reg.backendFor({ id: "ws2", name: "Two", store: "temp:" });
    expect(one).not.toBe(two);
    await one.commit({ files: { "a.md": "one" }, message: "m", author: AUTHOR });
    expect(await two.head()).toBeNull();
  });

  it.each(["file:./docs", "s3://my-bucket/p", "github:acme/handbook", "postgres://u:p@db/dm", "postgres:", "temp:/x"])(
    "assertAvailable no longer refuses %s",
    (store) => {
      expect(() => registry().assertAvailable(store, "Research Notes")).not.toThrow();
    },
  );

  it("a store that fails to open answers the new StoreUnavailableError message (no 'arrives next')", async () => {
    const reg = createStoreRegistry({
      baseDir: BASE,
      installId: "inst_1",
      loaders: { s3: async () => ({ openS3Store: async () => { throw new Error("boom secret-ish"); } }) },
    });
    const err = await reg.backendFor({ id: "ws9", name: "Research Notes", store: "s3://my-bucket/p" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailableError);
    expect((err as StoreUnavailableError).code).toBe("store_unavailable");
    expect((err as StoreUnavailableError).scheme).toBe("s3");
    expect((err as Error).message).toBe('Workspace "Research Notes" cannot use its store (s3:): the store could not be opened.');
    expect((err as Error).message).not.toContain("arrives next");
    expect((err as Error).message).not.toContain("boom");
  });

  it("StoreUnavailableError keeps its Phase 2 constructor and takes an optional detail", () => {
    const e = new StoreUnavailableError("file", "Notes");
    expect(e.code).toBe("store_unavailable");
    expect(e.scheme).toBe("file");
    expect(e.workspaceName).toBe("Notes");
    expect(new StoreUnavailableError("s3", "Notes", "bucket is gone.").message).toBe(
      'Workspace "Notes" cannot use its store (s3:): bucket is gone.',
    );
  });

  it("assertAvailable accepts temp: and throws StoreUrlError for a bad URL", () => {
    const reg = registry();
    expect(() => reg.assertAvailable("temp:", "x")).not.toThrow();
    expect(() => reg.assertAvailable("temp:lab", "x")).not.toThrow();
    expect(() => reg.assertAvailable("nope:", "x")).toThrow(StoreUrlError);
  });

  it("describes stores", () => {
    const reg = registry();
    expect(reg.describe("temp:")).toBe("temporary memory store — contents are lost when the server stops");
    expect(reg.describe("temp:scratch")).toBe("temporary memory store — contents are lost when the server stops");
    expect(reg.describe("temp:/x")).toBe("temporary folder");
    expect(reg.describe("file:./docs")).toBe('local folder "docs"');
    expect(reg.describe("file:./.draftmesh/workspaces/{id}")).toBe('managed folder inside "draftmesh"');
    expect(reg.describe("s3://my-bucket")).toBe("S3 bucket my-bucket");
    expect(reg.describe("github:a/b")).toBe("GitHub a/b");
    expect(reg.describe("postgres://db/dm")).toBe("Postgres db/dm");
  });

  it("close is idempotent and drops the cache", async () => {
    const reg = registry();
    const ws = { id: "ws1", name: "One", store: "temp:" };
    const before = await reg.backendFor(ws);
    await reg.close();
    await reg.close();
    expect(await reg.backendFor(ws)).not.toBe(before);
  });
});
