// Issue #73 — GET /v1/workspaces/{ws}/assets/{path…} on the hosted host, plus
// the docs route's refusal to serve an image as a (UTF-8-mangled) document.
// The hosted test host (#1407 Wave D): a BackendDocStore over a bare repo,
// content seeded as sync-ref commits, the real listener.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_OPAQUE_DOC_BYTES } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

// A real, deliberately NON-UTF-8 byte string: the PNG magic plus a lone 0xFF,
// which a `toString("utf8")` would replace with U+FFFD. That replacement is
// precisely the corruption these routes exist to stop, so the fixture has to
// be able to detect it.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01, 0x02, 0x7f,
]);

// A real SVG, including a script element: the bytes are served verbatim (the
// stored bytes are the truth) and the sandbox CSP — not a rewrite of the
// content — is what makes serving them safe.
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  "utf8"
);

// The host's TEXT document cap. Image assets are opaque-class (issue #140,
// ADR-013 amendment) and take DEFAULT_MAX_OPAQUE_DOC_BYTES instead — the
// per-file-cap test below proves both halves of that split.
const MAX_BYTES = 1_000_000;

describe("asset route (issue #73)", () => {
  let host: HostedTestHost;
  let ws: string;

  beforeEach(async () => {
    host = await startHostedTestHost({ maxDocumentBytes: MAX_BYTES });
    ws = await host.createWorkspace("Assets");
  });

  afterEach(async () => {
    await host.close();
  });

  const seed = (path: string, content: string | Uint8Array) => host.seedDoc(ws, path, content);

  function get(path: string, init: { method?: string; token?: string | null } = {}): Promise<Response> {
    return host.client(init.method ?? "GET", path, undefined, init.token === null ? { token: null } : {});
  }

  function assetUrl(path: string): string {
    return `/v1/workspaces/${ws}/assets/${path}`;
  }

  it("serves the raw bytes with the asset headers", async () => {
    await seed("shot.png", PNG_BYTES);

    const res = await get(assetUrl("shot.png"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("cache-control")).toBe("private, no-store");

    const got = Buffer.from(await res.arrayBuffer());
    // Byte-identical — not "same length", not "decodes to the same string".
    expect(got.equals(PNG_BYTES)).toBe(true);
  });

  it("names the workspace version the bytes were read at, in a header (issue #1648, spec §4.1)", async () => {
    await seed("shot.png", PNG_BYTES);
    await seed("note.md", "# Note\n");

    const res = await get(assetUrl("shot.png"));
    const doc = await get(`/v1/workspaces/${ws}/docs/note.md`);

    expect(res.status).toBe(200);
    const version = res.headers.get("x-draftmesh-version-id");
    // The same version a document read at the same tip names in its body:
    // the base a delete of this image sends.
    expect(version).toBe(((await doc.json()) as { versionId: string }).versionId);
    expect(version).not.toBe("");
    // A refused read names none.
    expect((await get(assetUrl("missing.png"))).headers.get("x-draftmesh-version-id")).toBeNull();
  });

  it("adds no Content-Security-Policy to a raster asset", async () => {
    // The sandbox policy is the SVG arm ONLY (issue #168): a .png response
    // must be byte-for-byte the header set it always carried, or the test
    // below proves nothing about the SVG case.
    await seed("shot.png", PNG_BYTES);

    const res = await get(assetUrl("shot.png"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  it("serves an .svg sandboxed (issue #168)", async () => {
    await seed("logo.svg", SVG_BYTES);

    const res = await get(assetUrl("logo.svg"));

    expect(res.status).toBe(200);
    // The exact type, so nosniff has something honest to pin.
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // The decision this issue records: an opaque origin with scripting off,
    // so navigating straight to the asset URL cannot run script same-origin.
    expect(res.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
    );
    expect(res.headers.get("content-security-policy")).not.toContain("allow-scripts");

    expect(Buffer.from(await res.arrayBuffer()).equals(SVG_BYTES)).toBe(true);
  });

  it("serves a nested path and picks the Content-Type per extension", async () => {
    await seed("screenshots/round-3/focus.jpeg", PNG_BYTES);

    const res = await get(assetUrl("screenshots/round-3/focus.jpeg"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });

  it("refuses a document through the asset route (not_found, never doc text)", async () => {
    await seed("plan.md", "# secret plan\n");

    const res = await get(assetUrl("plan.md"));

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("refuses an image through the DOCS route (no UTF-8 mangling)", async () => {
    await seed("shot.png", PNG_BYTES);

    const res = await get(`/v1/workspaces/${ws}/docs/shot.png`);

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("is not_found for an absent asset", async () => {
    const res = await get(assetUrl("nope.png"));
    expect(res.status).toBe(404);
  });

  it("rejects traversal and absolute-path attempts", async () => {
    // Seeded at the workspace ROOT: a resolver that dropped or collapsed the
    // `..` segments would serve these bytes, so a 200 here is a real escape.
    await seed("escape.png", PNG_BYTES);
    {
      for (const attempt of [
        "../escape.png",
        "%2e%2e/escape.png",
        "sub/../../escape.png",
        ".git/hooks/evil.png",
        "%2fetc%2fpasswd.png",
      ]) {
        const res = await get(assetUrl(attempt));
        expect([400, 404]).toContain(res.status);
        expect(res.headers.get("content-type")).not.toBe("image/png");
      }
    }
  });

  // Issue #1494: an image stored under a name git reads as `.git` behind an
  // invisible code point predates the rule that refuses it; the store reads
  // it (backend-doc-store-version-store proves that on the version store),
  // so the route must hand it the lookup. The plain `.git` / `git~1`
  // spellings are refused at the route, before any store. A stub store that
  // holds every path isolates the route's own gate: this host's git backend
  // cannot parse a tree that holds such a name.
  it("hands the store a lookup for a name #1494 refuses, never the plain .git spelling (#1494)", async () => {
    const asked: string[] = [];
    const store = {
      readAssetBytes: async (path: string) => {
        asked.push(path);
        return { ok: true, value: { bytes: new Uint8Array(PNG_BYTES), versionId: "v1" } };
      },
    } as unknown as DocStore;
    const stubbed = await startHostedTestHost({
      maxDocumentBytes: MAX_BYTES,
      docStores: { resolve: async () => ({ ok: true, value: store }) },
    });
    try {
      const url = (path: string) => `/v1/workspaces/stub-ws/assets/${path}`;
      const res = await stubbed.client("GET", url("%E2%80%8C.git/shot.png"));
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(PNG_BYTES)).toBe(true);

      for (const attempt of [".git/shot.png", "git~1/shot.png", "%E2%80%8C.git//shot.png"]) {
        expect((await stubbed.client("GET", url(attempt))).status, attempt).toBe(404);
      }
      expect(asked).toEqual(["\u200C.git/shot.png"]);
    } finally {
      await stubbed.close();
    }
  });

  it("answers payload_too_large past the OPAQUE per-file cap, not the text cap", async () => {
    // Over the text cap but under the opaque ceiling: served. The asset door
    // measures against the opaque class, the same cap the sync wire applies
    // to this path (maxDocBytesForPath, issue #140).
    await seed("big.png", Buffer.alloc(MAX_BYTES + 1, 0xab));
    const okRes = await get(assetUrl("big.png"));
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await okRes.arrayBuffer()).length).toBe(MAX_BYTES + 1);

    await seed("huge.png", Buffer.alloc(DEFAULT_MAX_OPAQUE_DOC_BYTES + 1, 0xab));

    const res = await get(assetUrl("huge.png"));

    expect(res.status).toBe(413);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("payload_too_large");
  });

  it("requires authorization and refuses a non-GET method", async () => {
    await seed("shot.png", PNG_BYTES);

    const unauthed = await get(assetUrl("shot.png"), { token: null });
    expect(unauthed.status).toBe(401);

    const posted = await get(assetUrl("shot.png"), { method: "POST" });
    expect(posted.status).toBe(405);
  });

  it("is not_found for an unregistered workspace", async () => {
    const res = await get("/v1/workspaces/no-such-ws/assets/shot.png");
    expect([401, 404]).toContain(res.status);
  });
});
