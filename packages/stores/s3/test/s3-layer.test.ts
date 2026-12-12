// The S3 store over the in-memory fake client: key layout, HEAD's
// compare-and-set, two "processes" racing on one prefix, the open-time
// conditional-write probe, the mirror, corrupt objects and the HEAD read cache.
import { describe, expect, it } from "vitest";
import { DocumentMovedError, HeadMovedError } from "@draftmesh/engine/version/backend";
import type { CommitInput, VersionBackend } from "@draftmesh/engine/version/backend";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { S3Location, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createKeyedMutex } from "@draftmesh/store-kit/mutex";
import { sha256Hex } from "@draftmesh/store-kit/codec";
import { createFakeS3ObjectClient } from "../src/fake-client.js";
import type { FakeS3ObjectClient } from "../src/fake-client.js";
import { S3ClientError } from "../src/object-client.js";
import type { S3PutCondition } from "../src/object-client.js";
import { openS3StoreWithClient } from "../src/index.js";
import { createS3Layer } from "../src/s3-layer.js";

const author = { name: "Tester", email: "tester@draftmesh.local" };

function location(prefix = "", mirror = false): S3Location {
  return { bucket: "bkt", prefix, mirror, endpoint: null, region: null, forcePathStyle: null };
}

function ctx(lines: string[] = []): StoreOpenContext {
  return { workspaceId: "ws", workspaceName: "WS", env: {}, log: (l) => lines.push(l) };
}

async function open(
  client: FakeS3ObjectClient,
  opts: { prefix?: string; mirror?: boolean; headCacheMs?: number; lines?: string[] } = {}
): Promise<VersionBackend> {
  const opened = await openS3StoreWithClient({
    location: location(opts.prefix ?? "", opts.mirror ?? false),
    ctx: ctx(opts.lines),
    client,
    mutex: createKeyedMutex(), // every open is its own "process"
    ...(opts.headCacheMs !== undefined ? { headCacheMs: opts.headCacheMs } : {}),
  });
  return opened.backend;
}

const commit = (b: VersionBackend, files: Record<string, string>, extra: Partial<CommitInput> = {}) =>
  b.commit({ files, message: "m", author, ...extra });

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

describe("s3 layer — key layout and HEAD compare-and-set", () => {
  for (const prefix of ["", "team/docs"]) {
    it(`prefix ${JSON.stringify(prefix)}: only blobs/<sha256>, commits/<id>.json and HEAD`, async () => {
      const client = createFakeS3ObjectClient();
      const b = await open(client, { prefix });
      await commit(b, { "a.md": "alpha", "dir/b.md": "beta" });
      await commit(b, { "a.md": "alpha 2" });
      const p = prefix === "" ? "" : `${prefix}/`;
      const keys = [...client.objects.keys()];
      const pattern = new RegExp(`^${p.replace("/", "\\/")}(blobs/[0-9a-f]{64}|commits/[0-9A-HJKMNP-TV-Z]{26}\\.json|HEAD)$`);
      for (const k of keys) expect(k).toMatch(pattern);
      expect(keys.filter((k) => k.startsWith(`${p}commits/`))).toHaveLength(2);
      expect(keys).toContain(`${p}HEAD`);
      expect(keys).toContain(`${p}blobs/${sha256Hex(Buffer.from("alpha"))}`);
      const head = JSON.parse(text(client.objects.get(`${p}HEAD`)!.body));
      expect(Object.keys(head)).toEqual(["v", "commitId", "seq"]);
      expect(head).toMatchObject({ v: 1, seq: 2 });
      expect(head.commitId).toBe(await b.head());
    });
  }

  it("the first commit uses If-None-Match; later ones If-Match the previous ETag", async () => {
    const client = createFakeS3ObjectClient();
    const conds: S3PutCondition[] = [];
    const put = client.put.bind(client);
    client.put = async (key, body, cond) => {
      const r = await put(key, body, cond);
      if (key === "HEAD") conds.push(cond);
      return r;
    };
    const b = await open(client);
    await commit(b, { "a.md": "1" });
    const etag1 = client.objects.get("HEAD")!.etag;
    await commit(b, { "a.md": "2" });
    const etag2 = client.objects.get("HEAD")!.etag;
    await commit(b, { "a.md": "3" });
    expect(conds).toEqual([{ ifNoneMatch: "*" }, { ifMatch: etag1 }, { ifMatch: etag2 }]);
  });

  it("two processes on one prefix: 10 parallel commits each land, contiguous seq, none lost", async () => {
    const client = createFakeS3ObjectClient();
    const one = await open(client);
    const two = await open(client);
    const writes = [
      ...Array.from({ length: 10 }, (_, i) => commit(one, { [`one/${i}.md`]: `one ${i}` })),
      ...Array.from({ length: 10 }, (_, i) => commit(two, { [`two/${i}.md`]: `two ${i}` })),
    ];
    const ids = await Promise.all(writes);
    expect(new Set(ids).size).toBe(20);
    const head = JSON.parse(text(client.objects.get("HEAD")!.body));
    expect(head.seq).toBe(20);
    // A third reader: one and two may each serve a HEAD read up to headCacheMs old.
    const reader = await open(client);
    const log = await reader.log({ limit: 100 });
    expect(log.entries).toHaveLength(20);
    expect(new Set(log.entries.map((e) => e.id))).toEqual(new Set(ids));
    expect(Object.keys(await reader.snapshot("main"))).toHaveLength(20);
    for (let i = 0; i < 10; i++) {
      expect(await reader.readFile!("main", `two/${i}.md`)).toBe(`two ${i}`);
      expect(await reader.readFile!("main", `one/${i}.md`)).toBe(`one ${i}`);
    }
  });
});

describe("s3 layer — an ambiguous HEAD publish", () => {
  it("a HEAD put that landed but answered precondition_failed (retried after a lost answer) is one commit", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client);
    await commit(b, { "a.md": "1" });
    const put = client.put.bind(client);
    let armed = true;
    client.put = async (key, bytes, cond) => {
      const r = await put(key, bytes, cond);
      if (key === "HEAD" && armed && r.ok) {
        armed = false;
        return { ok: false, reason: "precondition_failed" };
      }
      return r;
    };
    const id = await commit(b, { "a.md": "2" });
    expect(await b.head()).toBe(id);
    const log = await (await open(client)).log({});
    expect(log.entries.map((e) => e.id)[0]).toBe(id);
    expect(log.entries).toHaveLength(2);
  });

  for (const pinned of [true, false]) {
    it(`a HEAD put that landed, then another writer published on top, then precondition_failed: one durable commit (expectedHead ${pinned ? "set" : "unset"})`, async () => {
      const client = createFakeS3ObjectClient();
      const mine = await open(client);
      const other = await open(client);
      const base = await commit(mine, { "a.md": "base" });
      const put = client.put.bind(client);
      let armed = true;
      client.put = async (key, bytes, cond) => {
        const r = await put(key, bytes, cond);
        if (key === "HEAD" && armed && r.ok && cond !== null && "ifMatch" in cond) {
          armed = false;
          await commit(other, { "b.md": "from other" }); // lands on top of mine's (already applied) HEAD
          return { ok: false, reason: "precondition_failed" };
        }
        return r;
      };
      const id = await commit(mine, { "a.md": "mine" }, pinned ? { expectedHead: base } : {});
      const log = await (await open(client)).log({});
      expect(log.entries).toHaveLength(3);
      expect(log.entries[1]!.id).toBe(id);
      expect(log.entries[2]!.id).toBe(base);
      const fresh = await open(client);
      expect(await fresh.readFile!("main", "a.md")).toBe("mine");
      expect(await fresh.readFile!("main", "b.md")).toBe("from other");
    });
  }

  it("the probe accepts a create whose retried answer was precondition_failed", async () => {
    const client = createFakeS3ObjectClient();
    const put = client.put.bind(client);
    let first = true;
    client.put = async (key, bytes, cond) => {
      const r = await put(key, bytes, cond);
      if (first && key.startsWith(".probe/")) {
        first = false;
        return { ok: false, reason: "precondition_failed" };
      }
      return r;
    };
    await expect(open(client)).resolves.toBeDefined();
  });
});

describe("s3 layer — a lost HEAD race", () => {
  async function racing(otherFiles: Record<string, string>) {
    const client = createFakeS3ObjectClient();
    const mine = await open(client);
    const other = await open(client);
    const base = await commit(mine, { "doc.md": "v1", "other.md": "o1" });
    let armed = true;
    client.beforePut = async (key) => {
      if (key !== "HEAD" || !armed) return;
      armed = false;
      await commit(other, otherFiles);
    };
    return { client, mine, other, base };
  }

  it("without expectedHead the commit is retried and lands on top of the other writer", async () => {
    const { client, mine } = await racing({ "other.md": "o2" });
    const id = await commit(mine, { "doc.md": "v2" });
    expect(await mine.head()).toBe(id);
    const log = await (await open(client)).log({});
    expect(log.entries).toHaveLength(3);
    expect(await mine.readFile!("main", "other.md")).toBe("o2");
    expect(await mine.readFile!("main", "doc.md")).toBe("v2");
  });

  it("with expectedHead the lost race is HeadMovedError", async () => {
    const { mine, base } = await racing({ "other.md": "o2" });
    const err = await commit(mine, { "doc.md": "v2" }, { expectedHead: base }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HeadMovedError);
    expect(await mine.readFile!("main", "doc.md")).toBe("v1");
  });

  it("when the other writer changed the same document, expectedDocuments refuses with DocumentMovedError", async () => {
    const { mine } = await racing({ "doc.md": "theirs" });
    const err = await commit(mine, { "doc.md": "mine" }, {
      expectedDocuments: { "doc.md": sha256Hex(Buffer.from("v1")) },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentMovedError);
    expect((err as DocumentMovedError).paths).toEqual(["doc.md"]);
    expect(await mine.readFile!("main", "doc.md")).toBe("theirs");
  });
});

describe("s3 open — the conditional-write probe", () => {
  it("an endpoint that ignores conditions is refused as unsupported, naming the bucket", async () => {
    const client = createFakeS3ObjectClient();
    client.honourConditions = false;
    const err = await open(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("unsupported");
    expect((err as StoreOpenError).message).toContain("bkt");
    expect((err as StoreOpenError).message).toContain("conditional writes");
  });

  it("the probe leaves no object behind", async () => {
    const client = createFakeS3ObjectClient();
    await open(client, { prefix: "p" });
    expect([...client.objects.keys()]).toEqual([]);
  });

  for (const [sdkName, status, reason] of [
    ["AccessDenied", 403, "unauthorized"],
    ["InvalidAccessKeyId", 403, "unauthorized"],
    ["SignatureDoesNotMatch", 403, "unauthorized"],
    ["NoSuchBucket", 404, "not_found"],
    ["ECONNREFUSED", undefined, "unreachable"],
  ] as const) {
    it(`${sdkName} during the probe → ${reason}`, async () => {
      const client = createFakeS3ObjectClient();
      client.put = async () => {
        throw new S3ClientError("PutObject", sdkName, status);
      };
      const err = await open(client).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StoreOpenError);
      expect((err as StoreOpenError).reason).toBe(reason);
      expect((err as StoreOpenError).message).toContain("bkt");
    });
  }
});

describe("s3 mirror", () => {
  it("mirror on: tree/<path> is written and deleted with the commit", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client, { prefix: "m", mirror: true });
    await commit(b, { "a.md": "alpha", "dir/b.md": "beta" });
    expect(text(client.objects.get("m/tree/a.md")!.body)).toBe("alpha");
    expect(text(client.objects.get("m/tree/dir/b.md")!.body)).toBe("beta");
    await b.commit({ files: { "a.md": "alpha 2" }, deletePaths: ["dir/b.md"], message: "m", author });
    expect(text(client.objects.get("m/tree/a.md")!.body)).toBe("alpha 2");
    expect(client.objects.has("m/tree/dir/b.md")).toBe(false);
  });

  it("two writers: a late mirror put of a superseded commit is repaired to HEAD's bytes", async () => {
    const client = createFakeS3ObjectClient();
    const a = await open(client, { mirror: true });
    const b = await open(client, { mirror: true });
    await commit(a, { "a.md": "seed" });
    const put = client.put.bind(client);
    let armed = true;
    client.put = async (key, body, cond) => {
      if (key === "tree/a.md" && armed && text(body) === "from A") {
        armed = false;
        await commit(b, { "a.md": "from B" }); // B publishes and mirrors before A's delayed put lands
      }
      return put(key, body, cond);
    };
    await commit(a, { "a.md": "from A" });
    const fresh = await open(client);
    expect(await fresh.readFile!("main", "a.md")).toBe("from B");
    expect(text(client.objects.get("tree/a.md")!.body)).toBe("from B");
  });

  it("mirror off: no tree/ keys", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client, { prefix: "m" });
    await commit(b, { "a.md": "alpha" });
    expect([...client.objects.keys()].filter((k) => k.includes("tree/"))).toEqual([]);
  });

  it("a mirror failure is logged and the commit still stands", async () => {
    const client = createFakeS3ObjectClient();
    const lines: string[] = [];
    const b = await open(client, { mirror: true, lines });
    const put = client.put.bind(client);
    client.put = async (key, body, cond) => {
      if (key.startsWith("tree/")) throw new S3ClientError("PutObject", "SlowDown", 503);
      return put(key, body, cond);
    };
    const id = await commit(b, { "a.md": "alpha" });
    expect(await b.head()).toBe(id);
    expect(lines.some((l) => l.includes("afterPublish"))).toBe(true);
  });
});

describe("s3 layer — corrupt objects are typed errors", () => {
  it("corrupt HEAD", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client);
    await commit(b, { "a.md": "alpha" });
    client.objects.set("HEAD", { body: Buffer.from("{not json"), etag: '"x"' });
    const fresh = await open(client);
    await expect(fresh.head()).rejects.toThrow("store: corrupt HEAD");
    client.objects.set("HEAD", { body: Buffer.from('{"v":1,"commitId":"../x","seq":1}'), etag: '"x"' });
    await expect((await open(client)).head()).rejects.toThrow("store: corrupt HEAD");
  });

  it("corrupt commit", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client);
    const id = await commit(b, { "a.md": "alpha" });
    client.objects.set(`commits/${id}.json`, { body: Buffer.from('{"v":1}'), etag: '"x"' });
    await expect((await open(client)).log({})).rejects.toThrow(`store: corrupt commit ${id}`);
  });

  it("corrupt blob", async () => {
    const client = createFakeS3ObjectClient();
    const b = await open(client);
    await commit(b, { "a.md": "alpha" });
    const sha = sha256Hex(Buffer.from("alpha"));
    client.objects.set(`blobs/${sha}`, { body: Buffer.from("tampered"), etag: '"x"' });
    await expect((await open(client)).readFile!("main", "a.md")).rejects.toThrow(`store: corrupt blob ${sha}`);
  });
});

describe("s3 layer — HEAD read cache", () => {
  function counting(client: FakeS3ObjectClient): { headGets: () => number } {
    let n = 0;
    const get = client.get.bind(client);
    client.get = async (key) => {
      if (key === "HEAD") n++;
      return get(key);
    };
    return { headGets: () => n };
  }

  it("reads within the window reuse HEAD; commits always re-read it", async () => {
    const client = createFakeS3ObjectClient();
    const { headGets } = counting(client);
    const b = await open(client, { headCacheMs: 60_000 });
    await b.head();
    await b.head();
    await b.log({});
    expect(headGets()).toBe(1);
    await commit(b, { "a.md": "1" });
    expect(headGets()).toBe(2);
    await commit(b, { "a.md": "2" });
    expect(headGets()).toBe(3);
    await b.head();
    expect(headGets()).toBe(3);
  });

  it("after the window a read goes back to the bucket (and sees another writer)", async () => {
    const client = createFakeS3ObjectClient();
    const { headGets } = counting(client);
    const b = await open(client, { headCacheMs: 30 });
    const other = await open(client);
    await b.head();
    const id = await commit(other, { "x.md": "x" });
    const before = headGets();
    await new Promise((r) => setTimeout(r, 60));
    expect(await b.head()).toBe(id);
    expect(headGets()).toBe(before + 1);
  });
});

describe("s3 open — defaults and refusals", () => {
  it("headCacheMs defaults to 1000: two reads in a row fetch HEAD once", async () => {
    const client = createFakeS3ObjectClient();
    let n = 0;
    const get = client.get.bind(client);
    client.get = async (key) => {
      if (key === "HEAD") n++;
      return get(key);
    };
    const opened = await openS3StoreWithClient({ location: location(), ctx: ctx(), client, mutex: createKeyedMutex() });
    await opened.backend.head();
    await opened.backend.head();
    expect(n).toBe(1);
  });

  for (const prefix of ["a//b", "../x", "a/./b", "/lead"]) {
    it(`prefix ${JSON.stringify(prefix)} is refused as misconfigured`, async () => {
      const client = createFakeS3ObjectClient();
      const err = await open(client, { prefix }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StoreOpenError);
      expect((err as StoreOpenError).reason).toBe("misconfigured");
      expect(client.objects.size).toBe(0);
    });
  }

  it("close() is idempotent and releases once", async () => {
    let released = 0;
    const opened = await openS3StoreWithClient({
      location: location(),
      ctx: ctx(),
      client: createFakeS3ObjectClient(),
      onClose: () => released++,
    });
    await opened.close();
    await opened.close();
    expect(released).toBe(1);
  });
});

describe("s3 mirror — key safety", () => {
  it("never builds a tree/ key from a path with '..' or empty segments", async () => {
    const client = createFakeS3ObjectClient();
    const lines: string[] = [];
    const layer = createS3Layer({ client, prefix: "", log: (l) => lines.push(l) });
    const bytes = Buffer.from("x");
    const sha = sha256Hex(bytes);
    await layer.putBlob(sha, bytes);
    const entry = { sha256: sha, bytes: 1, enc: "utf8" as const };
    await layer.mirrorCommit(
      {
        v: 1,
        id: "01JAAAAAAAAAAAAAAAAAAAAAAA",
        parent: null,
        seq: 1,
        createdAt: 0,
        author,
        committer: null,
        message: "m",
        kind: null,
        changes: [["../x", entry], ["a/../b", entry], ["a//b", entry], ["ok.md", entry]],
        tree: null,
      },
      new Map()
    );
    expect([...client.objects.keys()].filter((k) => k.startsWith("tree/"))).toEqual(["tree/ok.md"]);
    expect(lines.filter((l) => l.includes("mirror skipped"))).toHaveLength(3);
  });
});
