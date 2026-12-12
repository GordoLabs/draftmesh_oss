// Issue #473 — the image asset write door on the HOSTED host (#1407 Wave D),
// through the real host wrapper and a BackendDocStore over a bare repo:
// PUT …/docs/{image} with contentBase64 → GET …/assets/{image} bytes → the
// sync tip carries the exact bytes (so a device pulls it like any pushed
// file) → audited as asset.write, not doc.commit.
//
// The store is built here rather than taken from the harness, so its commit
// audit sink can record what the store emits.

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { CaptureResult, CommitAuditOptions } from "@draftmesh/engine/version/commit-audit";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture.js";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const host = daemons.pop();
    await host?.close().catch(() => {});
  }
});

/** A real 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

interface AuditRow {
  action: string;
  target_ref: string;
}

const WS = "01IMAGEASSETWRITE000000000";

async function harness() {
  const backend = createTestVersionBackend();
  const rows: AuditRow[] = [];
  // One row per changed path, in the `{ws}/{path}@{versionId}` shape the
  // audit ledger stores.
  const record = (result: CaptureResult, action: string): void => {
    for (const path of result.changedPaths) {
      rows.push({ action, target_ref: `${WS}/${path}@${result.versionId}` });
    }
  };
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: 5_000_000,
    workspaceId: WS,
    audit: {
      record: async (result: CaptureResult, opts?: CommitAuditOptions) =>
        record(result, opts?.action ?? "doc.commit"),
      recordRollback: async (result: CaptureResult) => record(result, "doc.rollback"),
    },
    fallbackCommitAuthor: { name: "Hosted Tester", email: "tester@draftmesh.internal" },
  });
  const host = await startHostedTestHost({
    docStores: {
      resolve: async (ws) =>
        ws === WS ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } },
    },
  });
  daemons.push(host);
  return { host, backend, rows, ws: WS, client: host.client };
}

describe("image asset write door, hosted host (issue #473)", () => {
  it("saves a PNG through PUT …/docs, serves it from …/assets, captures it and audits asset.write", async () => {
    const { backend, rows, ws, client } = await harness();
    const imagePath = "notes/images/shot.png";

    const put = await client("PUT", `/v1/workspaces/${ws}/docs/${imagePath}`, {
      contentBase64: PNG.toString("base64"),
      baseVersionId: "",
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { versionId: string; contentHash: string };
    expect(saved.contentHash).toBe(`sha256:${createHash("sha256").update(PNG).digest("hex")}`);

    // The read door serves exactly those bytes; the sync tip holds them.
    const asset = await client("GET", `/v1/workspaces/${ws}/assets/${imagePath}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await asset.arrayBuffer()).equals(PNG)).toBe(true);
    const tipBytes = await readFileAt(backend, "main", imagePath);
    expect(Buffer.from(tipBytes as Uint8Array).equals(PNG)).toBe(true);

    // Still not a document: the doc read door answers not_found, the list omits it.
    expect((await client("GET", `/v1/workspaces/${ws}/docs/${imagePath}`)).status).toBe(404);
    const list = (await (await client("GET", `/v1/workspaces/${ws}/docs`)).json()) as {
      docs: { path: string }[];
    };
    expect(list.docs.some((d) => d.path === imagePath)).toBe(false);

    // The version the save named holds the exact bytes — the tree a device
    // pulls (spec D7).
    const captured = await readFileAt(backend, saved.versionId, imagePath);
    expect(Buffer.from(captured as Uint8Array).equals(PNG)).toBe(true);

    // Audited as a door write of an image (spec D9).
    expect(rows).toContainEqual(
      expect.objectContaining({ action: "asset.write", target_ref: `${ws}/${imagePath}@${saved.versionId}` })
    );
    expect(rows.some((r) => r.action === "doc.commit" && r.target_ref.includes(imagePath))).toBe(false);
  });

  it("a document save is still audited doc.commit, and an SVG is still refused", async () => {
    const { rows, ws, client } = await harness();
    const doc = await client("PUT", `/v1/workspaces/${ws}/docs/readme.md`, {
      content: "# hello\n",
      baseVersionId: "",
    });
    expect(doc.status).toBe(200);
    const docSaved = (await doc.json()) as { versionId: string };
    expect(rows).toContainEqual(
      expect.objectContaining({ action: "doc.commit", target_ref: `${ws}/readme.md@${docSaved.versionId}` })
    );

    const svg = await client("PUT", `/v1/workspaces/${ws}/docs/logo.svg`, {
      contentBase64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64"),
      baseVersionId: "",
    });
    expect(svg.status).toBe(400);
    expect(((await svg.json()) as { detail?: string }).detail).toMatch(/SVG images cannot be saved/);
  });
});
