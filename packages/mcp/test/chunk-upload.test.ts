import { describe, expect, it, vi } from "vitest";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";
import { resolveSaveContent } from "@draftmesh/engine/docs/save-content";
import { createChunkUploadStore, type ChunkCommitPayload, type ChunkStageReceipt, type ChunkUploadBinding, type ChunkUploadStore } from "../src/chunk-upload.js";

const binding: ChunkUploadBinding = { principalKey: "verified-user", authorityKey: "credential-hash", workspaceId: "ws", path: "doc.md", encoding: "text", baseVersionId: "v-base", maxBytes: 1024 * 1024 };
const success = { ok: true as const, value: { versionId: "v-saved" } };
const commit = () => vi.fn(async (_payload: ChunkCommitPayload) => success);
function receipt(result: DocResult<unknown>): ChunkStageReceipt {
  if (!result.ok || result.value === null || typeof result.value !== "object" || !("uploadId" in result.value)) throw new Error("Expected staging receipt");
  return result.value as ChunkStageReceipt;
}
async function start(store: ChunkUploadStore, content = "first", b = binding) {
  return receipt(await store.receive(b, { index: 0, content }, commit()));
}

describe("host-owned chunk uploads", () => {
  it("mints 128-bit IDs, stages bytes, and commits one concatenated body with its original base", async () => {
    const store = createChunkUploadStore();
    const save = commit();
    const first = receipt(await store.receive(binding, { index: 0, content: "First." }, save));
    expect(first).toMatchObject({ receivedBytes: 6, nextIndex: 1 });
    expect(first.uploadId).toMatch(/^[0-9a-f]{32}$/);
    expect(save).not.toHaveBeenCalled();
    expect(await store.receive(binding, { id: first.uploadId, index: 1, last: true, content: " Last." }, save)).toEqual(success);
    expect(save).toHaveBeenCalledExactlyOnceWith({ content: "First. Last.", baseVersionId: "v-base" });
    await store.close();
  });

  it("refuses a final first fragment before allocating or committing", async () => {
    const store = createChunkUploadStore();
    const save = commit();
    expect(await store.receive(binding, { index: 0, content: "all", last: true }, save)).toMatchObject({ ok: false, error: { code: "bad_request", detail: { nextIndex: 0 } } });
    expect(save).not.toHaveBeenCalled();
    await store.close();
  });

  it("acknowledges only identical previous fragments, including the last flag", async () => {
    const store = createChunkUploadStore();
    const save = commit();
    const first = await start(store, "one");
    const repeat = { id: first.uploadId, index: 0, content: "one", last: false };
    expect(await store.receive(binding, repeat, save)).toEqual({ ok: true, value: first });
    for (const wrong of [{ ...repeat, content: "two" }, { ...repeat, last: true }, { ...repeat, index: 3 }]) {
      expect(await store.receive(binding, wrong, save)).toMatchObject({ ok: false, error: { code: "bad_request", detail: { nextIndex: 1 } } });
    }
    expect(await store.receive(binding, { id: first.uploadId, index: 1, content: "two", last: true }, save)).toEqual(success);
    expect(save.mock.calls[0]![0].content).toBe("onetwo");
    await store.close();
  });

  it("binds identity, credential scope, workspace, path, encoding, base and byte limit without leaking IDs", async () => {
    const store = createChunkUploadStore();
    const first = await start(store);
    const save = commit();
    const changes: Partial<ChunkUploadBinding>[] = [{ principalKey: "other" }, { authorityKey: "other-token" }, { workspaceId: "other" }, { path: "other.md" }, { encoding: "base64" }, { baseVersionId: "other-base" }, { maxBytes: binding.maxBytes + 1 }];
    for (const change of changes) {
      expect(await store.receive({ ...binding, ...change }, { id: first.uploadId, index: 1, content: "last", last: true }, save)).toEqual({ ok: false, error: { code: "upload_expired" } });
    }
    expect(await store.receive(binding, { id: "unknown", index: 1, content: "last" }, save)).toEqual({ ok: false, error: { code: "upload_expired" } });
    expect(save).not.toHaveBeenCalled();
    await store.close();
  });

  it("shares a single concurrent final commit and caches exact final retries", async () => {
    const store = createChunkUploadStore();
    const first = await start(store);
    let finish!: (result: DocResult<{ versionId: string }>) => void;
    const save = vi.fn(() => new Promise<DocResult<{ versionId: string }>>(resolve => { finish = resolve; }));
    const final = { id: first.uploadId, index: 1, last: true, content: "last" };
    const a = store.receive(binding, final, save);
    const b = store.receive(binding, final, save);
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(await store.receive(binding, { ...final, content: "changed" }, save)).toMatchObject({ error: { code: "bad_request", detail: { nextIndex: 2 } } });
    finish(success);
    expect(await a).toEqual(success);
    expect(await b).toEqual(success);
    const neverSave = commit();
    expect(await store.receive(binding, final, neverSave)).toEqual(success);
    expect(neverSave).not.toHaveBeenCalled();
    expect(await store.receive({ ...binding, authorityKey: "other" }, final, save)).toEqual({ ok: false, error: { code: "upload_expired" } });
    await store.close();
  });

  it("retains failure and thrown callback results without a second save", async () => {
    for (const throws of [false, true]) {
      const store = createChunkUploadStore();
      const first = await start(store);
      const save = vi.fn(async (): Promise<DocResult<never>> => {
        if (throws) throw new Error("Internal secret must not escape");
        return { ok: false, error: { code: "precondition_failed", detail: "Original strict CAS" } };
      });
      const final = { id: first.uploadId, index: 1, content: "last", last: true };
      const result = await store.receive(binding, final, save);
      expect(result).toMatchObject({ ok: false, error: { code: throws ? "server_error" : "precondition_failed" } });
      expect(await store.receive(binding, final, save)).toEqual(result);
      expect(save).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain("secret");
      await store.close();
    }
  });

  it("expires idle stages and completions, while wrong indices do not refresh expiry", async () => {
    let time = 0;
    const store = createChunkUploadStore({ now: () => time, idleMs: 100 });
    const first = await start(store);
    time = 90;
    expect(await store.receive(binding, { id: first.uploadId, index: 8, content: "wrong" }, commit())).toMatchObject({ error: { code: "bad_request" } });
    time = 100;
    expect(await store.receive(binding, { id: first.uploadId, index: 1, content: "last" }, commit())).toMatchObject({ error: { code: "upload_expired" } });
    const second = await start(store);
    const final = { id: second.uploadId, index: 1, content: "last", last: true };
    await store.receive(binding, final, commit());
    time = 200;
    expect(await store.receive(binding, final, commit())).toMatchObject({ error: { code: "upload_expired" } });
    await store.close();
  });

  it("counts four active uploads per stable principal across different credentials", async () => {
    const store = createChunkUploadStore();
    for (let i = 0; i < 4; i += 1) await start(store, "", { ...binding, authorityKey: `credential-${i}` });
    expect(await store.receive({ ...binding, authorityKey: "fifth-token" }, { index: 0, content: "" }, commit())).toMatchObject({ error: { code: "bad_request" } });
    expect((await start(store, "", { ...binding, principalKey: "different" })).nextIndex).toBe(1);
    await store.close();
  });

  it("enforces process-wide active count and memory bounds and frees expired storage", async () => {
    let time = 0;
    const store = createChunkUploadStore({ maxActive: 2, maxStagedBytes: 8, idleMs: 100, now: () => time });
    await start(store, "aa");
    const second = await start(store, "bb");
    expect(await store.receive(binding, { index: 0, content: "" }, commit())).toMatchObject({ error: { code: "bad_request" } });
    expect(await store.receive(binding, { id: second.uploadId, index: 1, content: "c" }, commit())).toMatchObject({ error: { code: "payload_too_large" } });
    time = 100;
    expect((await start(store, "aaaa")).receivedBytes).toBe(4);
    await store.close();
  });

  it("bounds fragments and empty-part metadata without advancing a refused index", async () => {
    const store = createChunkUploadStore({ maxFragmentBytes: 3, maxParts: 2 });
    expect(await store.receive(binding, { index: 0, content: "four" }, commit())).toMatchObject({ error: { code: "payload_too_large" } });
    const first = await start(store, "");
    await store.receive(binding, { id: first.uploadId, index: 1, content: "" }, commit());
    expect(await store.receive(binding, { id: first.uploadId, index: 2, content: "" }, commit())).toMatchObject({ error: { code: "bad_request" } });
    await store.close();
  });

  it("measures joined UTF-8 across surrogate seams and empty intervening fragments", async () => {
    const store = createChunkUploadStore();
    const b = { ...binding, maxBytes: 4 };
    const first = await start(store, "\ud83d", b);
    expect(first.receivedBytes).toBe(3);
    await store.receive(b, { id: first.uploadId, index: 1, content: "" }, commit());
    const joined = receipt(await store.receive(b, { id: first.uploadId, index: 2, content: "\ude00" }, commit()));
    expect(joined.receivedBytes).toBe(4);
    const save = commit();
    expect(await store.receive(b, { id: first.uploadId, index: 3, last: true, content: "" }, save)).toEqual(success);
    expect(save.mock.calls[0]![0].content).toBe("😀");
    await store.close();
  });

  it("caps assembled UTF-8 and leaves the prior receipt intact on refusal", async () => {
    const store = createChunkUploadStore();
    const b = { ...binding, maxBytes: 3 };
    const first = await start(store, "ab", b);
    const save = commit();
    expect(await store.receive(b, { id: first.uploadId, index: 1, last: true, content: "é" }, save)).toMatchObject({ error: { code: "payload_too_large" } });
    expect(await store.receive(b, { id: first.uploadId, index: 1, last: true, content: "c" }, save)).toEqual(success);
    expect(save).toHaveBeenCalledExactlyOnceWith({ content: "abc", baseVersionId: "v-base" });
    await store.close();
  });

  it("joins arbitrary base64 quartet splits and leaves decoding to the ordinary save callback", async () => {
    const store = createChunkUploadStore();
    const b = { ...binding, path: "data.docx", encoding: "base64" as const, maxBytes: 5 };
    const first = await start(store, "a", b);
    await store.receive(b, { id: first.uploadId, index: 1, content: "GV" }, commit());
    const save = vi.fn(async (payload: ChunkCommitPayload) => {
      const decoded = resolveSaveContent(b.path, payload);
      expect(decoded.ok && decoded.kind === "binary" && Buffer.from(decoded.bytes).toString()).toBe("hello");
      return success;
    });
    expect(await store.receive(b, { id: first.uploadId, index: 2, content: "sbG8=", last: true }, save)).toEqual(success);
    expect(save).toHaveBeenCalledExactlyOnceWith({ contentBase64: "aGVsbG8=", baseVersionId: "v-base" });
    await store.close();
  });

  it("bounds encoded base64 before final validation and caches an ordinary malformed-content refusal", async () => {
    const store = createChunkUploadStore();
    const b = { ...binding, path: "data.docx", encoding: "base64" as const, maxBytes: 1 };
    const first = await start(store, "!", b);
    const save = vi.fn(async (payload: ChunkCommitPayload): Promise<DocResult<never>> => {
      const resolved = resolveSaveContent(b.path, payload);
      if (resolved.ok) throw new Error("Expected invalid base64");
      return { ok: false, error: { code: "bad_request", detail: resolved.detail } };
    });
    expect(await store.receive(b, { id: first.uploadId, index: 1, content: "xxxxx" }, save)).toMatchObject({ error: { code: "payload_too_large" } });
    const final = { id: first.uploadId, index: 1, content: "???", last: true };
    expect(await store.receive(b, final, save)).toMatchObject({ error: { code: "bad_request" } });
    await store.receive(b, final, save);
    expect(save).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it("evicts completed receipts by bounded count and serialized-result storage", async () => {
    const store = createChunkUploadStore({ maxCompleted: 1, maxCompletedBytes: 512 });
    const first = await start(store);
    const final = { id: first.uploadId, index: 1, last: true, content: "last" };
    await store.receive(binding, final, commit());
    const second = await start(store);
    await store.receive(binding, { ...final, id: second.uploadId }, commit());
    const noSave = commit();
    expect(await store.receive(binding, final, noSave)).toMatchObject({ error: { code: "upload_expired" } });
    const huge = await start(store);
    const hugeFinal = { ...final, id: huge.uploadId };
    await store.receive(binding, hugeFinal, async () => ({ ok: true, value: { huge: "x".repeat(512) } }));
    expect(await store.receive(binding, hugeFinal, noSave)).toMatchObject({ error: { code: "upload_expired" } });
    expect(noSave).not.toHaveBeenCalled();
    await store.close();
  });

  it("close drops stages, waits for owned final commits and refuses further receives", async () => {
    const store = createChunkUploadStore();
    const first = await start(store);
    await start(store, "unused");
    let finish!: (result: DocResult<{ versionId: string }>) => void;
    const final = store.receive(binding, { id: first.uploadId, index: 1, content: "last", last: true }, () => new Promise<DocResult<{ versionId: string }>>(resolve => { finish = resolve; }));
    let finished = false;
    const closing = store.close().then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(await store.receive(binding, { index: 0, content: "new" }, commit())).toMatchObject({ error: { code: "upload_expired" } });
    finish(success);
    expect(await final).toEqual(success);
    await closing;
    expect(finished).toBe(true);
    await store.close();
  });

  it("transfers 159 KiB in <=32 KiB pieces with exactly one callback", async () => {
    const store = createChunkUploadStore();
    const html = `<html><body>${"x".repeat(159 * 1024)}</body></html>`;
    const save = commit();
    let next = receipt(await store.receive({ ...binding, path: "mockup.html" }, { index: 0, content: html.slice(0, 32 * 1024) }, save));
    for (let offset = 32 * 1024; offset < html.length; offset += 32 * 1024) {
      const last = offset + 32 * 1024 >= html.length;
      const result = await store.receive({ ...binding, path: "mockup.html" }, { id: next.uploadId, index: next.nextIndex, content: html.slice(offset, offset + 32 * 1024), last }, save);
      if (!last) next = receipt(result);
      else expect(result).toEqual(success);
    }
    expect(save).toHaveBeenCalledExactlyOnceWith({ content: html, baseVersionId: "v-base" });
    await store.close();
  });
});
