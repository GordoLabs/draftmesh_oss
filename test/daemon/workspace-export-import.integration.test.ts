// Workspace zip export / import (hosted-only Phase 2 wave A, #1407;
// specs/workspace-export-import-design.md §5), through the hosted test host.
//
//   GET  /v1/workspaces/{ws}/export?format=zip[&versionId=<id>] → application/zip
//   POST /v1/workspaces/{ws}/import  (application/zip body)      → { versionId, imported, skipped }
//
// The two halves a stubbed store cannot show: markers ride IN the bytes both
// ways (D1/D6 — the opposite of the skill export), and an export imported
// into an empty workspace exports again byte-identical (D10).

import { describe, it, expect, afterEach, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { createHash } from "node:crypto";
import * as http from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Authorize, AuthorizeInput } from "@draftmesh/daemon/auth/authorize";
import type { DocAccessContext, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceExportAuditInput } from "@draftmesh/engine/version/commit-audit";
import {
  startHostedTestHost,
  type HostedTestHost,
  type StartHostedTestHostOptions,
} from "./hosted-helpers.js";

/** A marker that REALLY parses (the skill-export suite's envelope). */
const COMMENT_MARKER =
  '<!-- @draftmesh{"type":"comment","id":"c-01M2B8F58988NM8TVEB0SKYX35","author":"Reviewer",' +
  '"principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:00:00.000Z",' +
  '"status":"open","payload":{"text":"is this still true?"}} -->';
const SUGGESTION_MARKER =
  '<!-- @draftmesh{"type":"suggestion","id":"s-01M2B8F58988NM8TVEB0SKYX36","author":"Reviewer",' +
  '"principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:01:00.000Z",' +
  '"status":"open","payload":{"op":"replace","replacement":"shorter"}} -->';

const MANIFEST_PATH = ".draftmesh/export.json";
const encoder = new TextEncoder();

/** A PNG the sniffer accepts: the 8-byte signature, then a 1x1 IHDR chunk. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
  0x1f, 0x15, 0xc4, 0x89,
]);
/** Any bytes under a .docx name: a binary document is stored verbatim. */
const DOCX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80, 0x7f, 0x00, 0x01, 0xfe]);

const MARKDOWN_PATH = "notes/plan.md";
const MARKDOWN =
  `# Plan\n\nShip the export first. ${COMMENT_MARKER}\n\n` +
  `Then the import, which is longer. ${SUGGESTION_MARKER}\n`;

/** Every format the tree holds, a nested path, a space and a non-ASCII name, a BOM, CRLF, an empty file. */
function roundTripFiles(): Record<string, string | Uint8Array> {
  return {
    [MARKDOWN_PATH]: MARKDOWN,
    "README.md": "# Readme\n",
    "site/page.html": `<p>A page. ${COMMENT_MARKER}</p>\n`,
    "data/stats.json": '{"count": 3, "label": "naïve"}\n',
    "docs/brief.docx": DOCX,
    "img/logo.png": PNG,
    "deep/er/still/leaf.md": "# Leaf\n",
    "Team Notes/café menu.md": "# Café\n\nCrème brûlée, 4 €.\n",
    // A byte-order mark and CRLF endings are bytes too: the default UTF-8
    // decoder drops a BOM, which once made this round trip silently lossy.
    "bom.md": new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x20, 0x42, 0x4f, 0x4d, 0x0a]),
    // ...and a validated format must be validated PAST its BOM, never refused for it.
    "data/bom.json": new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}\n')]),
    "crlf.md": "# CRLF\r\n\r\nWindows line endings.\r\n",
    "empty.md": "",
  };
}

const hosts: HostedTestHost[] = [];

afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close().catch(() => {});
});

async function startHost(opts: StartHostedTestHostOptions = {}): Promise<HostedTestHost> {
  const host = await startHostedTestHost(opts);
  hosts.push(host);
  return host;
}

function bytesOf(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? encoder.encode(content) : content;
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function docUrl(ws: string, path: string): string {
  return `/v1/workspaces/${ws}/docs/${path.split("/").map(encodeURIComponent).join("/")}`;
}

interface Manifest {
  format: string;
  version: number;
  workspaceId: string;
  workspaceName: string;
  versionId: string;
  exportedAt: string;
  files: { path: string; bytes: number; sha256: string; notImportable?: string }[];
}

interface Exported {
  res: Response;
  zipBytes: Uint8Array;
  entries: Record<string, Uint8Array>;
  manifest: Manifest;
}

async function exportZip(h: HostedTestHost, ws: string, versionId?: string): Promise<Exported> {
  const q = versionId === undefined ? "" : `&versionId=${encodeURIComponent(versionId)}`;
  const res = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip${q}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/zip");
  const zipBytes = new Uint8Array(await res.arrayBuffer());
  const entries = unzipSync(zipBytes);
  const manifestBytes = entries[MANIFEST_PATH];
  expect(manifestBytes).toBeDefined();
  const manifest = JSON.parse(Buffer.from(manifestBytes!).toString("utf8")) as Manifest;
  return { res, zipBytes, entries, manifest };
}

interface ImportBody {
  versionId: string;
  imported: string[];
  skipped: { path: string; reason: string; detail?: string }[];
}

async function seedAll(h: HostedTestHost, ws: string, files: Record<string, string | Uint8Array>): Promise<string> {
  let versionId = "";
  for (const [path, content] of Object.entries(files)) versionId = (await h.seedDoc(ws, path, content)).versionId;
  return versionId;
}

describe("D10: export → import into an empty workspace → export is byte-identical", () => {
  it("round-trips every format with its markers in the bytes", async () => {
    const h = await startHost();
    const files = roundTripFiles();
    const paths = Object.keys(files).sort();
    const ws1 = await h.createWorkspace("Round trip");
    const head = await seedAll(h, ws1, files);

    // Premise: the fixture's markers really parse, so "the markers survived"
    // below cannot pass on a marker that was only ever inert text.
    const sourceRes = await h.client("GET", docUrl(ws1, MARKDOWN_PATH));
    expect(sourceRes.status).toBe(200);
    const sourceDoc = (await sourceRes.json()) as { content: string; markers: unknown[]; degradedCount: number };
    expect(sourceDoc.markers).toHaveLength(2);
    expect(sourceDoc.degradedCount).toBe(0);

    const first = await exportZip(h, ws1);
    expect(first.res.headers.get("x-dm-export-files")).toBe(String(paths.length));
    expect(first.res.headers.get("x-dm-export-version")).toBe(head);
    expect(first.res.headers.get("x-dm-export-omitted")).toBe("0");
    expect(first.res.headers.get("cache-control")).toBe("no-store");
    expect(first.res.headers.get("content-disposition")).toMatch(/^attachment; filename="round-trip-[0-9A-Za-z]{1,12}\.zip"$/u);

    // Every file at its own path, bytes verbatim — marker envelopes included.
    expect(Object.keys(first.entries).sort()).toEqual([...paths, MANIFEST_PATH].sort());
    for (const path of paths) {
      expect(Buffer.from(first.entries[path]!).equals(Buffer.from(bytesOf(files[path]!)))).toBe(true);
    }
    expect(Buffer.from(first.entries[MARKDOWN_PATH]!).toString("utf8")).toContain(COMMENT_MARKER);
    expect(Buffer.from(first.entries[MARKDOWN_PATH]!).toString("utf8")).toContain(SUGGESTION_MARKER);

    expect(first.manifest.format).toBe("draftmesh-workspace-export");
    expect(first.manifest.version).toBe(1);
    expect(first.manifest.workspaceId).toBe(ws1);
    expect(first.manifest.workspaceName).toBe("Round trip");
    expect(first.manifest.versionId).toBe(head);
    expect(first.manifest.files).toEqual(
      paths.map((path) => ({ path, bytes: bytesOf(files[path]!).byteLength, sha256: sha256(bytesOf(files[path]!)) }))
    );

    // The SAME zip into a fresh, empty workspace.
    const ws2 = await h.createWorkspace("Round trip");
    const imp = await h.client("POST", `/v1/workspaces/${ws2}/import`, first.zipBytes);
    expect(imp.status).toBe(200);
    const body = (await imp.json()) as ImportBody;
    expect(body.imported).toEqual(paths);
    expect(body.skipped).toEqual([]);
    expect(typeof body.versionId).toBe("string");

    const second = await exportZip(h, ws2);
    expect(second.res.headers.get("x-dm-export-version")).toBe(body.versionId);
    expect(Object.keys(second.entries).sort()).toEqual(Object.keys(first.entries).sort());
    for (const path of paths) {
      expect(Buffer.from(second.entries[path]!).equals(Buffer.from(first.entries[path]!))).toBe(true);
    }
    // The manifest differs only where the workspace and the instant do.
    const strip = (m: Manifest) => ({ ...m, workspaceId: "", versionId: "", exportedAt: "" });
    expect(strip(second.manifest)).toEqual(strip(first.manifest));
    expect(second.manifest.workspaceId).toBe(ws2);
    expect(second.manifest.versionId).toBe(body.versionId);

    // The imported document reads back with the same content and markers (D6: no restamp).
    const targetRes = await h.client("GET", docUrl(ws2, MARKDOWN_PATH));
    expect(targetRes.status).toBe(200);
    const targetDoc = (await targetRes.json()) as { content: string; markers: unknown[]; degradedCount: number };
    expect(targetDoc.content).toBe(sourceDoc.content);
    expect(targetDoc.markers).toEqual(sourceDoc.markers);
    expect(targetDoc.degradedCount).toBe(0);
    expect(await h.readDoc(ws2, MARKDOWN_PATH)).toBe(MARKDOWN);
  });
});

describe("#1517: a file an import would refuse is exported, and marked in the manifest", () => {
  it("the manifest's marks are exactly what the import of that zip skips", async () => {
    const h = await startHost();
    const ws1 = await h.createWorkspace("Source");
    const ws2 = await h.createWorkspace("Target");
    // A PNG once written through a text path: 0x89 became U+FFFD. Seeded as a
    // raw commit, the way such a file got into a real workspace.
    const mangled = new Uint8Array([0xef, 0xbf, 0xbd, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
    const good = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await seedAll(h, ws1, { "plan.md": "# Plan\n", "shots/bad.png": mangled, "shots/good.png": good });

    const out = await exportZip(h, ws1);
    expect(out.res.headers.get("x-dm-export-files")).toBe("3");
    // Exported verbatim: an export never drops bytes.
    expect([...out.entries["shots/bad.png"]!]).toEqual([...mangled]);
    const marked = out.manifest.files.filter((f) => f.notImportable !== undefined);
    expect(marked.map((f) => [f.path, f.notImportable])).toEqual([["shots/bad.png", "invalid_content"]]);

    const imp = await h.client("POST", `/v1/workspaces/${ws2}/import`, out.zipBytes);
    expect(imp.status).toBe(200);
    const body = (await imp.json()) as { imported: string[]; skipped: { path: string; reason: string }[] };
    expect(body.imported.sort()).toEqual(["plan.md", "shots/good.png"]);
    expect(body.skipped.map((s) => [s.path, s.reason])).toEqual(marked.map((f) => [f.path, f.notImportable]));

    // The second export has nothing left to mark.
    const again = await exportZip(h, ws2);
    expect(again.manifest.files.some((f) => f.notImportable !== undefined)).toBe(false);
  });
});

describe("export at a version (D4)", () => {
  it("exports the tree as it was at that version, and 404s an unknown one", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("History");
    const { versionId: v1 } = await h.seedDoc(ws, "a.md", "# A, first\n");
    await h.seedDoc(ws, "b.md", "# B\n");
    await h.seedDoc(ws, "a.md", "# A, second\n");

    const at = await exportZip(h, ws, v1);
    expect(Object.keys(at.entries).sort()).toEqual([MANIFEST_PATH, "a.md"]);
    expect(Buffer.from(at.entries["a.md"]!).toString("utf8")).toBe("# A, first\n");
    expect(at.manifest.versionId).toBe(v1);
    expect(at.res.headers.get("x-dm-export-version")).toBe(v1);
    expect(at.res.headers.get("x-dm-export-files")).toBe("1");

    for (const bogus of ["0".repeat(40), "not-a-version", v1.slice(0, 8)]) {
      const unknown = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip&versionId=${bogus}`);
      expect(unknown.status).toBe(404);
      await unknown.arrayBuffer();
    }

    // A ref spelling is resolved to the commit it names: the manifest and the
    // header always record a version, never a moving name.
    const tip = await h.backend(ws).head("main");
    const byRef = await exportZip(h, ws, "main");
    expect(byRef.manifest.versionId).toBe(tip);
    expect(byRef.res.headers.get("x-dm-export-version")).toBe(tip);
  });
});

describe("import admits only safe, in-scope paths (D8)", () => {
  it("drops and reports zip-slip, absolute, backslash, dot-prefixed and out-of-scope entries", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Hostile");
    const zip = zipSync({
      "../x.md": encoder.encode("# escape\n"),
      "/etc/x.md": encoder.encode("# absolute\n"),
      "a\\b.md": encoder.encode("# backslash\n"),
      "notes.txt": encoder.encode("plain text\n"),
      ".draftmesh/evil.md": encoder.encode("# hidden\n"),
      "ok.md": encoder.encode("# OK\n"),
    });
    const res = await h.client("POST", `/v1/workspaces/${ws}/import`, zip);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ImportBody;
    expect(body.imported).toEqual(["ok.md"]);
    const reasons = Object.fromEntries(body.skipped.map((s) => [s.path, s.reason]));
    expect(reasons).toEqual({
      "../x.md": "unsafe_path",
      "/etc/x.md": "unsafe_path",
      "a\\b.md": "unsafe_path",
      ".draftmesh/evil.md": "unsafe_path",
      "notes.txt": "out_of_scope",
    });
    expect(await h.readDoc(ws, "ok.md")).toBe("# OK\n");
    expect(await h.readDoc(ws, "notes.txt")).toBeNull();
    expect(await h.readDoc(ws, ".draftmesh/evil.md")).toBeNull();
  });

  it("a plain folder zip with no manifest imports", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Folder");
    const res = await h.client("POST", `/v1/workspaces/${ws}/import`, zipSync({ "folder/one.md": encoder.encode("# One\n") }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as ImportBody).imported).toEqual(["folder/one.md"]);
    expect(await h.readDoc(ws, "folder/one.md")).toBe("# One\n");
  });
});

describe("import is additive (D5)", () => {
  it("never deletes a file the archive does not carry", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Additive");
    await h.seedDoc(ws, "keep.md", `# Keep\n\n${COMMENT_MARKER}\n`);
    await h.seedDoc(ws, "replace.md", "# Old\n");
    const res = await h.client(
      "POST",
      `/v1/workspaces/${ws}/import`,
      zipSync({ "new.md": encoder.encode("# New\n"), "replace.md": encoder.encode("# Replaced\n") })
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as ImportBody).imported).toEqual(["new.md", "replace.md"]);
    expect(await h.readDoc(ws, "keep.md")).toBe(`# Keep\n\n${COMMENT_MARKER}\n`);
    expect(await h.readDoc(ws, "new.md")).toBe("# New\n");
    expect(await h.readDoc(ws, "replace.md")).toBe("# Replaced\n");
  });
});

describe("import refusals (D7)", () => {
  it("413s a body over the import ceiling", async () => {
    const h = await startHost({ maxImportBytes: 1024 });
    const ws = await h.createWorkspace("Capped");
    // Random bytes do not compress: the zip itself is well over 1 KiB.
    const noise = new Uint8Array(8 * 1024).map(() => Math.floor(Math.random() * 256));
    const zip = zipSync({ "big.md": noise }, { level: 0 });
    expect(zip.byteLength).toBeGreaterThan(1024);
    const res = await h.client("POST", `/v1/workspaces/${ws}/import`, zip).catch((err: unknown) => err);
    // The server refuses as the chunks arrive and destroys the socket, so the
    // client sees either the 413 or a reset; it must never be a 200.
    if (res instanceof Response) {
      expect(res.status).toBe(413);
      await res.arrayBuffer().catch(() => {});
    } else {
      expect(res).toBeInstanceOf(Error);
    }
    expect(await h.readDoc(ws, "big.md")).toBeNull();
  });

  it("413s an archive whose INFLATED size passes the ceiling though its body does not", async () => {
    const h = await startHost({ maxImportBytes: 4096 });
    const ws = await h.createWorkspace("Bomb");
    const zip = zipSync({ "a.md": encoder.encode("a".repeat(3000)), "b.md": encoder.encode("b".repeat(3000)) });
    expect(zip.byteLength).toBeLessThan(4096);
    const res = await h.client("POST", `/v1/workspaces/${ws}/import`, zip);
    expect(res.status).toBe(413);
    await res.arrayBuffer();
    expect(await h.readDoc(ws, "a.md")).toBeNull();
  });

  it("400s a body that is not a zip, a wrong Content-Type, and an archive with nothing importable", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Refusals");
    const notZip = await h.client("POST", `/v1/workspaces/${ws}/import`, encoder.encode("not a zip at all"));
    expect(notZip.status).toBe(400);
    await notZip.arrayBuffer();

    const good = zipSync({ "ok.md": encoder.encode("# OK\n") });
    const wrongType = await h.client("POST", `/v1/workspaces/${ws}/import`, good, {
      headers: { "content-type": "text/plain" },
    });
    expect(wrongType.status).toBe(400);
    await wrongType.arrayBuffer();
    const json = await h.client("POST", `/v1/workspaces/${ws}/import`, { files: [] });
    expect(json.status).toBe(400);
    await json.arrayBuffer();

    const nothing = await h.client("POST", `/v1/workspaces/${ws}/import`, zipSync({ "notes.txt": encoder.encode("x") }));
    expect(nothing.status).toBe(400);
    await nothing.arrayBuffer();

    const badManifest = await h.client(
      "POST",
      `/v1/workspaces/${ws}/import`,
      zipSync({ [MANIFEST_PATH]: encoder.encode('{"format":"something-else"}'), "ok.md": encoder.encode("# OK\n") })
    );
    expect(badManifest.status).toBe(400);
    await badManifest.arrayBuffer();

    expect(await h.readDoc(ws, "ok.md")).toBeNull();
  });

  it("405s any method but POST on /import and any but GET on export?format=zip", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Methods");
    const get = await h.client("GET", `/v1/workspaces/${ws}/import`);
    expect(get.status).toBe(405);
    await get.arrayBuffer();
    const post = await h.client("POST", `/v1/workspaces/${ws}/export?format=zip`, {});
    expect(post.status).toBe(405);
    await post.arrayBuffer();
  });
});

describe("import is spooled under the composed host's spool directory (#1506 D13)", () => {
  it("the body lands in one private file under importSpoolDir while it arrives, and is gone after", async () => {
    const root = await mkdtemp(join(tmpdir(), "dm-hosted-import-spool-"));
    try {
      const h = await startHost({ importSpoolDir: root });
      const ws = await h.createWorkspace("Spooled");
      const files: Record<string, Uint8Array> = {};
      for (let i = 0; i < 40; i++) files[`notes/n${String(i).padStart(2, "0")}.md`] = encoder.encode(`# Note ${i}\n`.padEnd(2048, "."));
      const zip = zipSync(files, { level: 0 });
      const half = Math.floor(zip.byteLength / 2);
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${h.base}/v1/workspaces/${ws}/import`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${h.token}`,
              origin: h.allowedOrigin,
              ...h.principalHeaders(),
              "content-type": "application/zip",
              "content-length": String(zip.byteLength),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.write(zip.subarray(0, half));
        // Half the body is in: the spool holds it, in its own directory.
        void vi
          .waitFor(async () => expect((await readdir(root)).filter((d) => d.startsWith("dm-import-"))).toHaveLength(1), {
            interval: 10,
          })
          .then(() => req.end(zip.subarray(half)), reject);
      });
      expect(status).toBe(200);
      expect(await readdir(root)).toEqual([]);
      for (const [path, data] of Object.entries(files)) {
        expect(await h.readDoc(ws, path)).toBe(Buffer.from(data).toString("utf8"));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("an empty workspace (D4)", () => {
  it("exports only the manifest", async () => {
    const h = await startHost();
    const ws = await h.createWorkspace("Empty");
    const out = await exportZip(h, ws);
    expect(Object.keys(out.entries)).toEqual([MANIFEST_PATH]);
    expect(out.manifest.files).toEqual([]);
    expect(out.manifest.versionId).toBe("");
    expect(out.res.headers.get("x-dm-export-files")).toBe("0");
  });
});

describe("authorization (D9)", () => {
  // The hosted test host has no grant model of its own (its `authorize` is
  // allow-all), so these drive the two seams the routes really consult: the
  // action each route authorizes with, and the store the resolver hands back.

  it("export authorizes as read and import as commit; a caller refused commit writes nothing", async () => {
    const seen: AuthorizeInput[] = [];
    const authorize: Authorize = async (input, handler) => {
      seen.push(input);
      if (input.action === "commit") return { status: "forbidden" };
      return { status: "ok", result: await handler() };
    };
    const h = await startHost({ authorize });
    const ws = await h.createWorkspace("Read only");
    await h.seedDoc(ws, "a.md", "# A\n");

    const exp = await exportZip(h, ws);
    expect(Object.keys(exp.entries).sort()).toEqual([MANIFEST_PATH, "a.md"]);
    expect(seen.filter((i) => i.targetWorkspaceId === ws).map((i) => i.action)).toContain("read");

    seen.length = 0;
    const imp = await h.client("POST", `/v1/workspaces/${ws}/import`, zipSync({ "b.md": encoder.encode("# B\n") }));
    expect(imp.status).toBe(403);
    await imp.arrayBuffer();
    expect(seen.map((i) => [i.targetWorkspaceId, i.action])).toEqual([[ws, "commit"]]);
    expect(await h.readDoc(ws, "b.md")).toBeNull();

    // #1506 R1: the refusal reaches a caller still uploading. The body is no
    // longer read before the caller is judged, and closing the socket on the
    // unread rest once reset the connection under a 12 MiB upload.
    const big = zipSync({ "big.bin.md": new Uint8Array(12 * 1024 * 1024) }, { level: 0 });
    const refused = await h.client("POST", `/v1/workspaces/${ws}/import`, big);
    expect(refused.status).toBe(403);
    await refused.arrayBuffer();
  });

  it("a store with neither seam: export and import both 404", async () => {
    let pinned: DocStore | null = null;
    const h = await startHost({
      docStores: {
        resolve: async (): Promise<DocResult<DocStore>> =>
          pinned === null ? { ok: false, error: { code: "not_found" } } : { ok: true, value: pinned },
      },
    });
    const ws = await h.createWorkspace("Pinned");
    await h.seedDoc(ws, "shared.md", "# Shared\n");
    await h.seedDoc(ws, "private.md", "# Private\n");
    // A store without the workspace-grained seams (a document-scoped store's shape).
    const { exportSnapshot: _noExport, importFiles: _noImport, ...withoutSeams } = h.docStore(ws);
    pinned = withoutSeams;

    const exp = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip`);
    expect(exp.status).toBe(404);
    await exp.arrayBuffer();
    const imp = await h.client("POST", `/v1/workspaces/${ws}/import`, zipSync({ "shared.md": encoder.encode("# Over\n") }));
    expect(imp.status).toBe(404);
    await imp.arrayBuffer();
    expect(await h.readDoc(ws, "shared.md")).toBe("# Shared\n");
  });

  it("#1580: the export resolve asks for the named refusal, and a store carrying one answers it instead of 404", async () => {
    const asked: DocAccessContext[] = [];
    let served: DocStore | null = null;
    const h = await startHost({
      docStores: {
        resolve: async (_ws: string, ctx: DocAccessContext): Promise<DocResult<DocStore>> => {
          asked.push(ctx);
          return served === null ? { ok: false, error: { code: "not_found" } } : { ok: true, value: served };
        },
      },
    });
    const ws = await h.createWorkspace("Whole-workspace grantee");
    await h.seedDoc(ws, "a.md", "# A\n");
    // The view-restricted shape a grantee gets: no exportSnapshot. With the
    // resolver's refusal on it, the route names the rule.
    const { exportSnapshot: _omit, ...withoutSeam } = h.docStore(ws);
    served = { ...withoutSeam, exportRefusal: { code: "export_owner_only" } };
    const named = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip`);
    expect(named.status).toBe(403);
    expect(await named.json()).toMatchObject({
      code: "export_owner_only",
      action: "forbidden",
      message: "Only the workspace's owner or an organization admin can export it.",
      retryable: false,
    });
    expect(asked.at(-1)?.workspaceExport).toBe(true);

    // Without one, the same store is the byte-identical 404 an unknown workspace gets.
    served = withoutSeam;
    const hidden = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip`);
    expect(hidden.status).toBe(404);
    served = null;
    const unknown = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip`);
    expect(unknown.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());

    // No other route asks: the document read's resolve carries no flag.
    served = h.docStore(ws);
    asked.length = 0;
    const read = await h.client("GET", docUrl(ws, "a.md"));
    expect(read.status).toBe(200);
    await read.arrayBuffer();
    expect(asked.some((ctx) => ctx.workspaceExport === true)).toBe(false);
  });
});

describe("the workspace.exported audit row (#1579)", () => {
  /** The host's own store for `ws`, with an observable (or failing) recorder. */
  function recordingHost(record: (input: WorkspaceExportAuditInput) => Promise<void>) {
    let host: HostedTestHost | null = null;
    return {
      opts: {
        docStores: {
          resolve: async (ws: string): Promise<DocResult<DocStore>> => {
            const store = host!.docStore(ws);
            return { ok: true, value: { ...store, recordWorkspaceExport: record } };
          },
        },
      } satisfies StartHostedTestHostOptions,
      bind: (h: HostedTestHost) => {
        host = h;
      },
    };
  }

  it("an admitted export records its version, file count and request id once, before the bytes", async () => {
    const rows: WorkspaceExportAuditInput[] = [];
    const rig = recordingHost(async (input) => {
      rows.push(input);
    });
    const h = await startHost(rig.opts);
    rig.bind(h);
    const ws = await h.createWorkspace("Audited");
    await h.seedDoc(ws, "a.md", "# A\n");
    const head = (await h.seedDoc(ws, "b.md", "# B\n")).versionId;

    const out = await exportZip(h, ws);
    expect(rows).toEqual([
      { versionId: head, files: 2, omitted: 0, requestId: out.res.headers.get("x-request-id") },
    ]);

    // A refused export — an unknown version — writes none.
    const bogus = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip&versionId=${"0".repeat(40)}`);
    expect(bogus.status).toBe(404);
    await bogus.arrayBuffer();
    expect(rows).toHaveLength(1);
  });

  it("an export whose row cannot be written is refused 500, and no zip leaves", async () => {
    const rig = recordingHost(async () => {
      throw new Error("ledger unavailable");
    });
    const h = await startHost(rig.opts);
    rig.bind(h);
    const ws = await h.createWorkspace("Unrecorded");
    await h.seedDoc(ws, "a.md", "# A\n");

    const res = await h.client("GET", `/v1/workspaces/${ws}/export?format=zip`);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-dm-export-files")).toBeNull();
    expect(await res.json()).toMatchObject({ code: "server_error" });
  });
});
