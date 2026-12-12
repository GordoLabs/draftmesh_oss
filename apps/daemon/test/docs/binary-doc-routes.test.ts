// Issue #139 — binary documents through the /v1 doc routes, against the hosted
// test host (#1407 Wave D: BackendDocStore over a bare repo, real host
// wrapper): PUT contentBase64 → GET envelope / ?raw=1 bytes → stored
// byte-identity → versioned raw reads → cap arithmetic.

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { maxDocBytesForPath } from "@draftmesh/contracts";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const host = daemons.pop();
    await host?.close().catch(() => {});
  }
});

/** ZIP-shaped, deliberately NON-UTF-8 bytes — a UTF-8 round-trip mangles them. */
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0d, 0x0a, 0x89, 0xff, 0xfe, 0x00, 0x01, 0x7f]);

function sha256Of(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function harness(opts?: { maxDocumentBytes?: number }) {
  const host = await startHostedTestHost(opts);
  daemons.push(host);
  const ws = await host.createWorkspace();
  return { host, ws, client: host.client };
}

describe("binary doc routes (issue #139)", () => {
  it("PUT contentBase64 → JSON envelope, raw bytes, disk byte-identity, versioned raw reads", async () => {
    const { host, ws, client } = await harness();
    const docUrl = `/v1/workspaces/${ws}/docs/report.docx`;

    // Create via contentBase64; the response hash is the raw-bytes rule.
    const put = await client("PUT", docUrl, {
      contentBase64: ZIP_BYTES.toString("base64"),
      baseVersionId: "",
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { versionId: string; contentHash: string };
    expect(saved.versionId.length).toBeGreaterThan(0);
    expect(saved.contentHash).toBe(sha256Of(ZIP_BYTES));

    // JSON read: bounded metadata envelope — no content, no bytes, no markers.
    const jsonRead = await client("GET", docUrl);
    expect(jsonRead.status).toBe(200);
    const envelope = (await jsonRead.json()) as Record<string, unknown>;
    expect(envelope).toEqual({
      path: "report.docx",
      encoding: "binary",
      byteSize: ZIP_BYTES.byteLength,
      versionId: saved.versionId,
      contentHash: sha256Of(ZIP_BYTES),
    });

    // Raw door: exact bytes, assets-door header recipe.
    const raw = await client("GET", `${docUrl}?raw=1`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
    expect(raw.headers.get("content-disposition")).toContain("attachment");
    expect(raw.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await raw.arrayBuffer()).equals(ZIP_BYTES)).toBe(true);

    // The stored bytes on the sync tip are byte-identical (I1).
    const stored = await readFileAt(host.backend(ws), "main", "report.docx");
    expect(stored).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(stored as Uint8Array).equals(ZIP_BYTES)).toBe(true);

    // Second version, then the FIRST version's bytes through ?versionId&raw=1.
    const v2Bytes = Buffer.concat([ZIP_BYTES, Buffer.from([0x00, 0xfe])]);
    const put2 = await client("PUT", docUrl, {
      contentBase64: v2Bytes.toString("base64"),
      baseVersionId: saved.versionId,
    });
    expect(put2.status).toBe(200);

    const oldRaw = await client("GET", `${docUrl}?versionId=${saved.versionId}&raw=1`);
    expect(oldRaw.status).toBe(200);
    expect(Buffer.from(await oldRaw.arrayBuffer()).equals(ZIP_BYTES)).toBe(true);

    // JSON version read of a binary doc: metadata, never bytes.
    const oldJson = await client("GET", `${docUrl}?versionId=${saved.versionId}`);
    expect(oldJson.status).toBe(200);
    expect(await oldJson.json()).toEqual({
      encoding: "binary",
      byteSize: ZIP_BYTES.byteLength,
      contentHash: sha256Of(ZIP_BYTES),
    });
  });

  it("refuses ?raw=1 on a text doc and ?export on a binary doc as bad_request", async () => {
    const { ws, client } = await harness();
    const put = await client("PUT", `/v1/workspaces/${ws}/docs/plan.md`, {
      content: "# Plan\n",
      baseVersionId: "",
    });
    expect(put.status).toBe(200);
    const rawText = await client("GET", `/v1/workspaces/${ws}/docs/plan.md?raw=1`);
    expect(rawText.status).toBe(400);

    const putBin = await client("PUT", `/v1/workspaces/${ws}/docs/deck.pptx`, {
      contentBase64: ZIP_BYTES.toString("base64"),
      baseVersionId: "",
    });
    expect(putBin.status).toBe(200);
    const exported = await client("GET", `/v1/workspaces/${ws}/docs/deck.pptx?export=pdf`);
    expect(exported.status).toBe(400);
  });

  it("enforces body discipline at the route: wrong field for the format is bad_request", async () => {
    const { ws, client } = await harness();
    const binWithText = await client("PUT", `/v1/workspaces/${ws}/docs/report.docx`, {
      content: "not bytes",
      baseVersionId: "",
    });
    expect(binWithText.status).toBe(400);
    const textWithB64 = await client("PUT", `/v1/workspaces/${ws}/docs/plan.md`, {
      contentBase64: ZIP_BYTES.toString("base64"),
      baseVersionId: "",
    });
    expect(textWithB64.status).toBe(400);
    const invalidB64 = await client("PUT", `/v1/workspaces/${ws}/docs/report.docx`, {
      contentBase64: "not-base64!!!",
      baseVersionId: "",
    });
    expect(invalidB64.status).toBe(400);
  });

  it("cap arithmetic: the OPAQUE cap governs binary paths (issue #140), cap+1 is payload_too_large", async () => {
    // The harness's text cap is tiny; a binary path's ceiling is the
    // per-class opaque cap (maxDocBytesForPath), so a binary doc well past
    // the text cap still saves, and one decoded byte past the OPAQUE cap is
    // the 413 — through the (per-class) JSON envelope, which must not be
    // what rejects either payload.
    const textCap = 64 * 1024;
    const { ws, client } = await harness({ maxDocumentBytes: textCap });
    const opaqueCap = maxDocBytesForPath("max.docx", textCap);
    expect(opaqueCap).toBe(5_000_000);

    const exact = Buffer.alloc(opaqueCap, 0xab);
    const okPut = await client("PUT", `/v1/workspaces/${ws}/docs/max.docx`, {
      contentBase64: exact.toString("base64"),
      baseVersionId: "",
    });
    expect(okPut.status).toBe(200);

    // One decoded byte over: the STORE's semantic cap answers 413.
    const over = Buffer.alloc(opaqueCap + 1, 0xab);
    const overPut = await client("PUT", `/v1/workspaces/${ws}/docs/over.docx`, {
      contentBase64: over.toString("base64"),
      baseVersionId: "",
    });
    expect(overPut.status).toBe(413);
    const envelope = (await overPut.json()) as { code?: string; limitMb?: number };
    expect(envelope.code).toBe("payload_too_large");

    // The TEXT cap still governs text paths.
    const bigText = "x".repeat(textCap + 1);
    const textPut = await client("PUT", `/v1/workspaces/${ws}/docs/big.md`, {
      content: bigText,
      baseVersionId: "",
    });
    expect(textPut.status).toBe(413);
  });

  it("an unregistered extension stays a non-document on the routes (I9)", async () => {
    const { ws, client } = await harness();
    const put = await client("PUT", `/v1/workspaces/${ws}/docs/archive.zip`, {
      contentBase64: ZIP_BYTES.toString("base64"),
      baseVersionId: "",
    });
    expect(put.status).toBe(400);
    const read = await client("GET", `/v1/workspaces/${ws}/docs/archive.zip`);
    expect(read.status).toBe(404);
  });
});
