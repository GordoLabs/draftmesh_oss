// dev/seed.ts: the demo seeding `pnpm dev:web` runs against the OSS host, driven by a recording fetch.
import { describe, expect, it } from "vitest";
import { SEED_DOCS, seedDemo, type SeedFetch } from "../dev/seed.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

const BASE = "http://127.0.0.1:5230";
const TOKEN = "internal-token";

function recorder(opts: { failPut?: string; listStatus?: number } = {}): { fetchFn: SeedFetch; calls: Call[] } {
  const calls: Call[] = [];
  let n = 0;
  const fetchFn: SeedFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body !== undefined ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    if (init.method === "GET") {
      const status = opts.listStatus ?? 200;
      return { ok: status === 200, status, json: async () => ({ workspaces: [{ ws: "WS1", path: "DraftMesh Demo" }] }) };
    }
    if (init.method === "PUT" && opts.failPut !== undefined && url.endsWith(opts.failPut)) {
      return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
    }
    n += 1;
    return { ok: true, status: 200, json: async () => ({ versionId: `v${n}` }) };
  };
  return { fetchFn, calls };
}

describe("seedDemo", () => {
  it("lists workspaces, then creates the three documents with an empty base and the bearer", async () => {
    const { fetchFn, calls } = recorder();
    const report = await seedDemo(BASE, TOKEN, fetchFn);

    expect(calls[0]).toMatchObject({ url: `${BASE}/v1/workspaces`, method: "GET" });
    expect(calls[0]!.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);

    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.url)).toEqual([
      `${BASE}/v1/workspaces/WS1/docs/Welcome.md`,
      `${BASE}/v1/workspaces/WS1/docs/Guides/Writing%20a%20spec.md`,
      `${BASE}/v1/workspaces/WS1/docs/Notes/Agent%20policy.md`,
    ]);
    for (const put of puts) {
      expect(put.body!["baseVersionId"]).toBe("");
      expect(typeof put.body!["content"]).toBe("string");
      expect(put.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    }
    expect(calls.some((c) => c.url.includes("draftmesh.policy.yml"))).toBe(false);
    expect(report).toEqual({
      workspaceId: "WS1",
      documents: ["Welcome.md", "Guides/Writing a spec.md", "Notes/Agent policy.md"],
      markers: 3,
      failures: [],
    });
  });

  it("posts each marker with the versionId the previous write returned", async () => {
    const { fetchFn, calls } = recorder();
    await seedDemo(BASE, TOKEN, fetchFn);

    // Write order: PUT Welcome (v1), comment (v2), question (v3), PUT spec (v4), suggestion (v5), PUT policy (v6).
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.url)).toEqual([
      `${BASE}/v1/workspaces/WS1/docs/Welcome.md/markers`,
      `${BASE}/v1/workspaces/WS1/docs/Welcome.md/markers`,
      `${BASE}/v1/workspaces/WS1/docs/Guides/Writing%20a%20spec.md/markers`,
    ]);
    expect(posts.map((c) => c.body!["baseVersionId"])).toEqual(["v1", "v2", "v4"]);
    expect(posts.map((c) => c.body!["type"])).toEqual(["comment", "question", "suggestion"]);
    expect(posts[0]!.body!["payload"]).toMatchObject({ text: expect.any(String) });
    expect(posts[1]!.body!["payload"]).toMatchObject({ prompt: expect.any(String) });
    expect(posts[2]!.body!["payload"]).toMatchObject({ op: "replace", replacement: expect.any(String) });
    for (const post of posts) expect(post.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    // The wire requires spliceByteOffset: the quote's index in the document.
    const welcome = SEED_DOCS[0]!;
    const quote = (posts[0]!.body!["anchor"] as { quote: string; spliceByteOffset: number }).quote;
    expect(posts[0]!.body!["anchor"]).toEqual({ quote, spliceByteOffset: welcome.content.indexOf(quote) });
    expect(welcome.content.indexOf(quote)).toBeGreaterThan(0);
  });

  it("anchors every marker on a quote that occurs exactly once in its document", () => {
    for (const doc of SEED_DOCS) {
      for (const m of doc.markers) expect(doc.content.split(m.quote).length - 1, `${doc.path}: ${m.quote}`).toBe(1);
    }
  });

  it("reports a failed PUT without throwing, skips that document's markers and goes on", async () => {
    const { fetchFn, calls } = recorder({ failPut: "/Welcome.md" });
    const report = await seedDemo(BASE, TOKEN, fetchFn);

    expect(report.failures).toEqual(["Welcome.md: create failed (HTTP 500, boom)"]);
    expect(report.documents).toEqual(["Guides/Writing a spec.md", "Notes/Agent policy.md"]);
    expect(calls.filter((c) => c.method === "POST" && c.url.includes("Welcome.md"))).toHaveLength(0);
    expect(report.markers).toBe(1);
  });

  it("reports a failed workspace list and a throwing fetch without throwing", async () => {
    const { fetchFn } = recorder({ listStatus: 503 });
    const listed = await seedDemo(BASE, TOKEN, fetchFn);
    expect(listed).toMatchObject({ workspaceId: null, documents: [], failures: ["list workspaces: HTTP 503"] });

    const thrown = await seedDemo(BASE, TOKEN, async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(thrown.failures).toEqual(["list workspaces: ECONNREFUSED"]);
  });
});
