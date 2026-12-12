import { describe, expect, it } from "vitest";
import { DATASTORE_FORM_KINDS, toStoreUrl } from "../src/settings/store-url-form";

const s3 = { kind: "s3" as const, bucket: "", prefix: "", region: "", endpoint: "", forcePathStyle: false };
const gh = { kind: "github" as const, repo: "", directory: "", branch: "" };

describe("toStoreUrl", () => {
  it("offers every kind once", () => {
    expect(DATASTORE_FORM_KINDS.map((k) => k.kind).sort()).toEqual(["file", "github", "postgres", "s3", "temp"]);
  });

  it("folder: file: + the path, trimmed; empty path is missing", () => {
    expect(toStoreUrl({ kind: "file", path: "  /srv/docs " })).toEqual({ ok: true, store: "file:/srv/docs" });
    expect(toStoreUrl({ kind: "file", path: "data/notes" })).toEqual({ ok: true, store: "file:data/notes" });
    expect(toStoreUrl({ kind: "file", path: "   " })).toEqual({ ok: false, missing: "Folder path" });
  });

  it("s3: bucket alone, no query and no trailing slash", () => {
    expect(toStoreUrl({ ...s3, bucket: "team-docs" })).toEqual({ ok: true, store: "s3://team-docs" });
  });

  it("s3: prefix slashes trimmed, options encoded, forcePathStyle only when checked", () => {
    expect(
      toStoreUrl({
        ...s3,
        bucket: "team-docs",
        prefix: "/notes/2026/",
        region: "eu-west-1",
        endpoint: "https://minio.example.com:9000/a b",
        forcePathStyle: true,
      }),
    ).toEqual({
      ok: true,
      store:
        "s3://team-docs/notes/2026?endpoint=https%3A%2F%2Fminio.example.com%3A9000%2Fa%20b&region=eu-west-1&forcePathStyle=true",
    });
    expect(toStoreUrl({ ...s3, bucket: "b-1", region: "us-east-1" })).toEqual({ ok: true, store: "s3://b-1?region=us-east-1" });
  });

  it("s3: empty bucket is missing", () => {
    expect(toStoreUrl({ ...s3, prefix: "x" })).toEqual({ ok: false, missing: "Bucket" });
  });

  it("github: owner/repo, directory and branch", () => {
    expect(toStoreUrl({ ...gh, repo: "acme/docs" })).toEqual({ ok: true, store: "github:acme/docs" });
    expect(toStoreUrl({ ...gh, repo: "acme/docs", directory: "/handbook/", branch: "main" })).toEqual({
      ok: true,
      store: "github:acme/docs/handbook#main",
    });
  });

  it("a path field holding # or ? is refused, never re-read as a branch or an option", () => {
    expect(toStoreUrl({ ...gh, repo: "acme/docs", directory: "notes#v2" })).toEqual({ ok: false, invalid: "Directory cannot contain # or ?." });
    expect(toStoreUrl({ ...gh, repo: "acme/docs", branch: "a?b" })).toEqual({ ok: false, invalid: "Branch cannot contain # or ?." });
    expect(toStoreUrl({ ...s3, bucket: "team-docs", prefix: "a#b" })).toEqual({ ok: false, invalid: "Prefix cannot contain # or ?." });
  });

  it("github: empty repository is missing", () => {
    expect(toStoreUrl({ ...gh, branch: "main" })).toEqual({ ok: false, missing: "Repository" });
  });

  it("postgres: a connection string is used as typed (trimmed); server-env is bare postgres:", () => {
    const conn = "postgres://app@db.example.com:5432/draftmesh?sslmode=require";
    expect(toStoreUrl({ kind: "postgres", mode: "connection", connectionString: ` ${conn} ` })).toEqual({ ok: true, store: conn });
    expect(toStoreUrl({ kind: "postgres", mode: "connection", connectionString: "" })).toEqual({ ok: false, missing: "Connection string" });
    expect(toStoreUrl({ kind: "postgres", mode: "server-env" })).toEqual({ ok: true, store: "postgres:" });
  });

  it("temp: temp:", () => {
    expect(toStoreUrl({ kind: "temp" })).toEqual({ ok: true, store: "temp:" });
  });
});
