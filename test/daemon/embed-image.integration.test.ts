// Issue #478 — POST /v1/workspaces/{ws}/docs/{path}/embed-image on the hosted
// host (spec `specs/phone-image-upload-design.md` D5).
//
// The phone's one direct write: the server builds `![alt](src)`, places it at
// a block boundary, and commits it through the ordinary save door with the
// CLIENT's base. The hosted test host (#1407 Wave D) over the cloud's
// BackendDocStore on a bare repo, built here so its commit audit sink records
// what the store emits; the real request listener.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { CaptureResult, CommitAuditOptions } from "@draftmesh/engine/version/commit-audit";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

/** Bearer + JSON; the host's front-listener stand-in adds the default session principal. */
function authedHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
const SRC = "images/photo.png";
const IMG = `![photo](${SRC})`;

/** Two markers written by OTHER people — bytes a marker-stripped save would delete. */
const PRIYA =
  '<!-- @draftmesh{"type":"comment","id":"01PRIYACOMMENT0000000000000","author":"Priya","principalId":"01PRIYA","principalKind":"user","status":"open","anchor":"Alpha beta","payload":{"text":"Is this right?"}} -->';
const RAJ =
  '<!-- @draftmesh{"type":"comment","id":"01RAJCOMMENT00000000000000","author":"Raj","principalId":"01RAJ","principalKind":"user","status":"open","anchor":"Closing words","payload":{"text":"Tighten this."}} -->';
const MARKED_DOC = `# Plan\n\nAlpha beta gamma.\n${PRIYA}\n\nMiddle paragraph.\n\nClosing words.\n${RAJ}\n`;

describe("POST /v1/workspaces/{ws}/docs/{path}/embed-image", () => {
  const WS = "01EMBEDIMAGEWORKSPACE00000";
  let host: HostedTestHost;
  let backend: VersionBackend;
  /** One audit action per version the store recorded, in order. */
  let auditActions: string[];
  let base: string;
  let fixture: { workspaceId: string; ownerToken: string };

  beforeEach(async () => {
    backend = createTestVersionBackend();
    auditActions = [];
    const store = createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId: WS,
      audit: {
        record: async (_result: CaptureResult, opts?: CommitAuditOptions) => {
          auditActions.push(opts?.action ?? "doc.commit");
        },
        recordRollback: async () => {
          auditActions.push("doc.rollback");
        },
      },
      fallbackCommitAuthor: { name: "Hosted Tester", email: "tester@draftmesh.internal" },
    });
    host = await startHostedTestHost({
      maxDocumentBytes: 1_000_000,
      docStores: {
        resolve: async (ws) =>
          ws === WS ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } },
      },
    });
    base = host.base;
    fixture = { workspaceId: WS, ownerToken: host.token };
  });

  afterEach(async () => {
    await host.close();
  });

  /** The stored bytes at `path` on the sync tip. */
  async function stored(path: string): Promise<string | null> {
    const content = await readFileAt(backend, "main", path);
    if (content === null) return null;
    return typeof content === "string" ? content : Buffer.from(content).toString("utf8");
  }

  /** Commit `content` at `path` on the sync ref, as a device push would land it. */
  async function seed(path: string, content: string): Promise<void> {
    await backend.commit({
      ref: "main",
      files: { [path]: content },
      message: `seed ${path}`,
      author: { name: "Sync Seeder", email: "seed@example.com" },
    });
  }

  function docUrl(path: string, suffix = ""): string {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encoded}${suffix}`;
  }

  async function put(path: string, body: unknown): Promise<Response> {
    return fetch(docUrl(path), {
      method: "PUT",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify(body),
    });
  }

  async function embed(path: string, body: unknown): Promise<Response> {
    return fetch(docUrl(path, "/embed-image"), {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify(body),
    });
  }

  async function read(path: string): Promise<{ content: string; versionId: string; markers: Array<{ id: string }> }> {
    const res = await fetch(docUrl(path), { headers: authedHeaders(fixture.ownerToken) });
    expect(res.status).toBe(200);
    return (await res.json()) as { content: string; versionId: string; markers: Array<{ id: string }> };
  }

  /** Create plan.md through the save door; returns its versionId. */
  async function createDoc(content: string, path = "plan.md"): Promise<string> {
    const res = await put(path, { content, baseVersionId: "" });
    expect(res.status).toBe(200);
    return ((await res.json()) as { versionId: string }).versionId;
  }

  /** Every commit on the workspace's sync ref. */
  async function commitCount(): Promise<number> {
    const page = await backend.log({ limit: 1000, ref: "main" });
    return page.entries.length;
  }

  it("200 {versionId}: the image line lands at the end of the document as ONE ordinary commit", async () => {
    const v1 = await createDoc("# Plan\n\nBody.\n");
    const commitsBefore = await commitCount();
    const auditBefore = auditActions.length;

    const res = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { versionId: string };
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId).not.toBe(v1);

    const after = await read("plan.md");
    expect(after.content).toBe(`# Plan\n\nBody.\n\n${IMG}\n`);
    expect(after.versionId).toBe(body.versionId);
    expect(await stored("plan.md")).toBe(after.content);
    expect(await commitCount()).toBe(commitsBefore + 1);
    // Audited as ONE ordinary document commit — never an asset write.
    expect(auditActions.slice(auditBefore)).toEqual(["doc.commit"]);
  });

  it("with `after`: the image follows the block holding the passage", async () => {
    const doc = "# Plan\n\nAlpha beta gamma.\nstill alpha.\n\nNext.\n";
    const v1 = await createDoc(doc);
    const res = await embed("plan.md", {
      baseVersionId: v1,
      src: SRC,
      alt: "photo",
      after: { quote: "beta", spliceByteOffset: doc.indexOf("beta") },
    });
    expect(res.status).toBe(200);
    expect((await read("plan.md")).content).toBe(
      `# Plan\n\nAlpha beta gamma.\nstill alpha.\n\n${IMG}\n\nNext.\n`
    );
  });

  it("an image upload that moved the workspace head does not stale the embed made against the pre-upload base", async () => {
    const v1 = await createDoc("Body.\n");
    const upload = await put(SRC, { contentBase64: PNG.toString("base64"), baseVersionId: "" });
    expect(upload.status).toBe(200);

    const res = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo" });
    expect(res.status).toBe(200);
    expect((await read("plan.md")).content).toBe(`Body.\n\n${IMG}\n`);
  });

  it("the document changed since the client's base → 412 precondition_failed, nothing written", async () => {
    const v1 = await createDoc("Body.\n");
    const moved = await put("plan.md", { content: "Body, edited elsewhere.\n", baseVersionId: v1 });
    expect(moved.status).toBe(200);

    const res = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo" });
    expect(res.status).toBe(412);
    expect(((await res.json()) as { code: string }).code).toBe("precondition_failed");
    expect(await stored("plan.md")).toBe("Body, edited elsewhere.\n");
  });

  it("a passage that does not resolve exactly → 409 anchor_not_found, nothing written", async () => {
    const v1 = await createDoc("Body.\n");
    for (const after of [
      { quote: "not in this document", spliceByteOffset: 0 },
      { quote: "   ", spliceByteOffset: 0 },
      { quote: "", spliceByteOffset: 0 },
    ]) {
      const res = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo", after });
      expect(res.status).toBe(409);
      const env = (await res.json()) as { code: string; retryable: boolean };
      expect(env.code).toBe("anchor_not_found");
      expect(env.retryable).toBe(false);
    }
    expect(await stored("plan.md")).toBe("Body.\n");
  });

  // Found by the #478 runtime check, missed by three verify rounds because no
  // stale-base case carried `after`: the plan reads HEAD before save() checks
  // the base, so a passage that MOVED answered 409 and the phone never retried.
  it("with `after`, a passage that moved since the client's base → 412, and the re-derived retry lands", async () => {
    const doc = "# Plan\n\nIntro.\n\nOrder gravel.\n\nLast.\n";
    const v1 = await createDoc(doc);
    const staleAfter = { quote: "Order gravel.", spliceByteOffset: doc.indexOf("Order gravel.") };
    const edited = "# Plan\n\nA line added above, elsewhere.\n\nIntro.\n\nOrder gravel.\n\nLast.\n";
    expect((await put("plan.md", { content: edited, baseVersionId: v1 })).status).toBe(200);

    const stale = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo", after: staleAfter });
    expect(stale.status).toBe(412);
    expect(((await stale.json()) as { code: string }).code).toBe("precondition_failed");
    expect(await stored("plan.md")).toBe(edited);

    const fresh = await read("plan.md");
    const retry = await embed("plan.md", {
      baseVersionId: fresh.versionId,
      src: SRC,
      alt: "photo",
      after: { quote: "Order gravel.", spliceByteOffset: fresh.content.indexOf("Order gravel.") },
    });
    expect(retry.status).toBe(200);
    expect((await read("plan.md")).content).toBe(
      `# Plan\n\nA line added above, elsewhere.\n\nIntro.\n\nOrder gravel.\n\n${IMG}\n\nLast.\n`
    );
  });

  it("a bad anchor sent with a base that is not HEAD → 412 first, then 409 against the fresh head", async () => {
    const v1 = await createDoc("Body.\n");
    // Only a SIBLING file moves the head — the document itself is unchanged.
    expect((await put("other.md", { content: "Elsewhere.\n", baseVersionId: "" })).status).toBe(200);
    const after = { quote: "not in this document", spliceByteOffset: 0 };

    const first = await embed("plan.md", { baseVersionId: v1, src: SRC, alt: "photo", after });
    expect(first.status).toBe(412);

    const fresh = await read("plan.md");
    const second = await embed("plan.md", { baseVersionId: fresh.versionId, src: SRC, alt: "photo", after });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe("anchor_not_found");
    expect(await stored("plan.md")).toBe("Body.\n");
  });

  it("a non-.md document → 400 bad_request, nothing written", async () => {
    const v1 = await createDoc('{"a":1}\n', "data.json");
    const res = await embed("data.json", { baseVersionId: v1, src: SRC, alt: "photo" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    expect(await stored("data.json")).toBe('{"a":1}\n');
  });

  it("a malformed body → 400 bad_request, nothing written", async () => {
    const v1 = await createDoc("Body.\n");
    const bad: unknown[] = [
      { baseVersionId: v1, src: "images/../secret.png", alt: "photo" },
      { baseVersionId: v1, src: "https://example.com/x.png", alt: "photo" },
      { baseVersionId: v1, src: "images/photo.svg", alt: "photo" },
      { baseVersionId: v1, src: SRC, alt: "a](javascript:x)" },
      { baseVersionId: v1, src: SRC, alt: "<!-- @draftmesh" },
      { baseVersionId: v1, src: SRC, alt: "two\nlines" },
      { baseVersionId: v1, src: SRC, alt: "x".repeat(121) },
      { baseVersionId: "", src: SRC, alt: "photo" },
      { src: SRC, alt: "photo" },
      { baseVersionId: v1, src: SRC, alt: "photo", after: { quote: "Body" } },
      { baseVersionId: v1, src: SRC, alt: "photo", extra: true },
    ];
    for (const body of bad) {
      const res = await embed("plan.md", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("bad_request");
    }
    expect(await stored("plan.md")).toBe("Body.\n");
  });

  it("a document carrying other people's markers → 200 and every marker byte intact", async () => {
    // Committed as a device sync would land it — the save door would
    // (rightly) refuse to let this caller author Priya's marker.
    await seed("plan.md", MARKED_DOC);
    const before = await read("plan.md");
    expect(before.markers.map((m) => m.id).sort()).toEqual(
      ["01PRIYACOMMENT0000000000000", "01RAJCOMMENT00000000000000"].sort()
    );

    const res = await embed("plan.md", {
      baseVersionId: before.versionId,
      src: SRC,
      alt: "photo",
      after: { quote: "Alpha beta", spliceByteOffset: MARKED_DOC.indexOf("Alpha beta") },
    });
    expect(res.status).toBe(200);

    const after = await read("plan.md");
    // Placed after Priya's marker (it sits inside the paragraph's run), and
    // the ONLY change is the inserted block: stripping it gives the original
    // bytes back, both markers verbatim.
    expect(after.content).toBe(MARKED_DOC.replace(`${PRIYA}\n\n`, `${PRIYA}\n\n${IMG}\n\n`));
    expect(after.content.replace(`${IMG}\n\n`, "")).toBe(MARKED_DOC);
    expect(after.content).toContain(PRIYA);
    expect(after.content).toContain(RAJ);
    expect(parseMarkers(after.content).annotations.map((a) => a.id).sort()).toEqual(
      before.markers.map((m) => m.id).sort()
    );
  });
});
