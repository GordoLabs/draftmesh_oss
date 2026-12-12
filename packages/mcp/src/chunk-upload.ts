import { randomBytes } from "node:crypto";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";

export interface ChunkUploadBinding {
  /** Stable host-verified principal, for the four-upload allowance. */
  principalKey: string;
  /** Verified credential/scope fingerprint, never a declared agent name. */
  authorityKey: string;
  workspaceId: string;
  path: string;
  encoding: "text" | "base64";
  baseVersionId: string;
  maxBytes: number;
}
export interface ChunkUploadPart { id?: string; index: number; last?: boolean; content: string }
export interface ChunkStageReceipt { uploadId: string; receivedBytes: number; nextIndex: number }
export interface ChunkCommitPayload { content?: string; contentBase64?: string; baseVersionId: string }
export interface ChunkUploadStore {
  receive<T>(binding: ChunkUploadBinding, part: ChunkUploadPart,
    commit: (payload: ChunkCommitPayload) => Promise<DocResult<T>>): Promise<DocResult<T | ChunkStageReceipt>>;
  close(): Promise<void>;
}
export interface ChunkUploadOptions {
  now?: () => number;
  idleMs?: number;
  maxActivePerPrincipal?: number;
  maxActive?: number;
  maxStagedBytes?: number;
  maxCompleted?: number;
  maxCompletedBytes?: number;
  maxFragmentBytes?: number;
  maxParts?: number;
}

interface Upload {
  binding: ChunkUploadBinding;
  parts: string[];
  last: ChunkUploadPart;
  nextIndex: number;
  receivedBytes: number;
  units: number;
  touched: number;
  flight?: Promise<DocResult<unknown>>;
}
interface Completed {
  binding: ChunkUploadBinding;
  last: ChunkUploadPart;
  resultJson: string;
  bytes: number;
  touched: number;
  nextIndex: number;
}

const bindingKeys = ["principalKey", "authorityKey", "workspaceId", "path", "encoding", "baseVersionId", "maxBytes"] as const;
const sameBinding = (a: ChunkUploadBinding, b: ChunkUploadBinding) => bindingKeys.every(k => a[k] === b[k]);
const samePart = (a: ChunkUploadPart, b: ChunkUploadPart) => a.index === b.index && a.content === b.content && (a.last === true) === (b.last === true);
const expired = (): DocResult<never> => ({ ok: false, error: { code: "upload_expired" } });
const badIndex = (nextIndex: number): DocResult<never> => ({ ok: false, error: { code: "bad_request", detail: { nextIndex } } });

/**
 * Host-lifetime staging. No store or request callback survives a completed
 * commit. Active UTF-16 payloads and completed serialized receipts each have
 * a 64 MiB ceiling (128 MiB combined, plus bounded map metadata); fragments
 * are at most 256 KiB UTF-8, with at most 4096 parts per upload (including
 * empty parts). Joining can transiently allocate one extra copy.
 * Expiry is lazy on receive; shutdown clears state and waits for owned saves.
 */
export function createChunkUploadStore(opts: ChunkUploadOptions = {}): ChunkUploadStore {
  const now = opts.now ?? Date.now;
  const idle = opts.idleMs ?? 15 * 60_000;
  const perPrincipal = opts.maxActivePerPrincipal ?? 4;
  const maxActive = opts.maxActive ?? 64;
  const maxStaged = opts.maxStagedBytes ?? 64 * 1024 * 1024;
  const maxCompleted = opts.maxCompleted ?? 128;
  const maxCompletedBytes = opts.maxCompletedBytes ?? 64 * 1024 * 1024;
  const fragmentCap = opts.maxFragmentBytes ?? 256 * 1024;
  const maxParts = opts.maxParts ?? 4096;
  for (const limit of [idle, perPrincipal, maxActive, maxStaged, maxCompleted, maxCompletedBytes, fragmentCap, maxParts]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Chunk upload limits must be positive safe integers");
  }
  const active = new Map<string, Upload>();
  const completed = new Map<string, Completed>();
  let stagedBytes = 0;
  let receiptBytes = 0;
  let closed = false;
  let closing: Promise<void> | undefined;

  function removeActive(id: string, upload: Upload) {
    if (active.delete(id)) stagedBytes -= upload.units * 2;
  }
  function removeCompleted(id: string, receipt: Completed) {
    if (completed.delete(id)) receiptBytes -= receipt.bytes;
  }
  function prune(at: number) {
    for (const [id, upload] of active) {
      if (upload.flight === undefined && at - upload.touched >= idle) removeActive(id, upload);
    }
    for (const [id, receipt] of completed) {
      if (at - receipt.touched >= idle) removeCompleted(id, receipt);
    }
  }
  function remember(id: string, upload: Upload, result: DocResult<unknown>) {
    if (closed) return;
    let resultJson: string;
    try { resultJson = JSON.stringify(result); } catch { return; }
    const bytes = (resultJson.length + upload.last.content.length) * 2;
    if (bytes > maxCompletedBytes) return;
    while (completed.size >= maxCompleted || receiptBytes + bytes > maxCompletedBytes) {
      const oldest = completed.entries().next().value as [string, Completed] | undefined;
      if (oldest === undefined) break;
      removeCompleted(...oldest);
    }
    completed.set(id, { binding: upload.binding, last: upload.last, resultJson, bytes, touched: now(), nextIndex: upload.nextIndex });
    receiptBytes += bytes;
  }

  async function receive<T>(binding: ChunkUploadBinding, part: ChunkUploadPart,
    commit: (payload: ChunkCommitPayload) => Promise<DocResult<T>>): Promise<DocResult<T | ChunkStageReceipt>> {
    if (closed) return expired();
    const at = now();
    prune(at);
    let upload: Upload;
    let id = part.id;
    if (id !== undefined) {
      const done = completed.get(id);
      if (done !== undefined) {
        if (!sameBinding(done.binding, binding)) return expired();
        if (!samePart(done.last, part)) return badIndex(done.nextIndex);
        done.touched = at;
        // LRU ordering also keeps the bounded completion cache useful.
        completed.delete(id); completed.set(id, done);
        return JSON.parse(done.resultJson) as DocResult<T>;
      }
      const found = active.get(id);
      if (found === undefined || !sameBinding(found.binding, binding)) return expired();
      upload = found;
      if (part.index === upload.nextIndex - 1) {
        if (!samePart(upload.last, part)) return badIndex(upload.nextIndex);
        upload.touched = at;
        if (upload.flight !== undefined) return upload.flight as Promise<DocResult<T>>;
        return { ok: true, value: { uploadId: id, receivedBytes: upload.receivedBytes, nextIndex: upload.nextIndex } };
      }
      if (upload.flight !== undefined || part.index !== upload.nextIndex) return badIndex(upload.nextIndex);
    } else {
      if (part.index !== 0 || part.last === true) return badIndex(0);
      if (![binding.principalKey, binding.authorityKey, binding.workspaceId, binding.path].every(s => typeof s === "string" && s.length > 0 && s.length <= 4096) ||
          (binding.encoding !== "text" && binding.encoding !== "base64") || typeof binding.baseVersionId !== "string" ||
          binding.baseVersionId.length > 4096 || !Number.isSafeInteger(binding.maxBytes) || binding.maxBytes < 0 || binding.maxBytes > Number.MAX_SAFE_INTEGER / 4) {
        return { ok: false, error: { code: "bad_request" } };
      }
      if (active.size >= maxActive || [...active.values()].filter(u => u.binding.principalKey === binding.principalKey).length >= perPrincipal) {
        return { ok: false, error: { code: "bad_request", detail: "Too many active chunk uploads; finish an upload or wait for expiry." } };
      }
      do { id = randomBytes(16).toString("hex"); } while (active.has(id) || completed.has(id));
      upload = { binding: { ...binding }, parts: [], last: { index: -1, content: "" }, nextIndex: 0, receivedBytes: 0, units: 0, touched: at };
    }
    if (!Number.isSafeInteger(part.index) || part.index < 0 || typeof part.content !== "string" || (part.last !== undefined && typeof part.last !== "boolean")) {
      return badIndex(upload.nextIndex);
    }
    if (Buffer.byteLength(part.content) > fragmentCap) {
      return { ok: false, error: { code: "payload_too_large", detail: `A chunk fragment exceeds the ${fragmentCap}-byte transfer limit.` } };
    }
    if (upload.nextIndex >= maxParts) return { ok: false, error: { code: "bad_request", detail: "Too many chunk parts; restart with larger fragments." } };
    let receivedBytes = upload.receivedBytes + Buffer.byteLength(part.content);
    // Separately encoded lone surrogates use 3+3 bytes; the joined pair uses4.
    let previous: string | undefined;
    for (let index = upload.parts.length - 1; index >= 0; index -= 1) {
      if (upload.parts[index]!.length > 0) { previous = upload.parts[index]; break; }
    }
    if (previous && part.content && highSurrogate(previous.charCodeAt(previous.length - 1)) && lowSurrogate(part.content.charCodeAt(0))) receivedBytes -= 2;
    const encodedLimit = binding.encoding === "base64" ? 4 * Math.ceil(binding.maxBytes / 3) : binding.maxBytes;
    // Final payload joining creates a copy; its last fragment also survives
    // in the in-flight identity check. Reserve both retained strings.
    const addedUnits = part.content.length * (part.last === true ? 2 : 1);
    if (receivedBytes > encodedLimit || stagedBytes + addedUnits * 2 > maxStaged) {
      return { ok: false, error: { code: "payload_too_large" } };
    }
    upload.parts.push(part.content);
    upload.units += addedUnits;
    upload.receivedBytes = receivedBytes;
    upload.last = { ...part };
    upload.nextIndex += 1;
    upload.touched = at;
    stagedBytes += addedUnits * 2;
    active.set(id!, upload);
    if (part.last !== true) return { ok: true, value: { uploadId: id!, receivedBytes, nextIndex: upload.nextIndex } };

    const content = upload.parts.join("");
    upload.parts = [];
    const payload: ChunkCommitPayload = binding.encoding === "text"
      ? { content, baseVersionId: binding.baseVersionId }
      : { contentBase64: content, baseVersionId: binding.baseVersionId };
    // Publish the flight synchronously before invoking any request callback.
    // Identical concurrent final calls receive this one promise and result.
    const uploadId = id!;
    upload.flight = Promise.resolve().then(() => commit(payload)).catch((): DocResult<T> => ({ ok: false, error: { code: "server_error" } }))
      .then(result => {
        removeActive(uploadId, upload);
        upload.parts = [];
        remember(uploadId, upload, result);
        return result;
      });
    return upload.flight as Promise<DocResult<T>>;
  }

  return { receive, close: () => {
    if (closing !== undefined) return closing;
    closed = true;
    completed.clear(); receiptBytes = 0;
    const flights: Promise<DocResult<unknown>>[] = [];
    for (const [id, upload] of active) {
      if (upload.flight !== undefined) flights.push(upload.flight);
      else removeActive(id, upload);
    }
    closing = Promise.allSettled(flights).then(() => { active.clear(); stagedBytes = 0; });
    return closing;
  } };
}

const highSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const lowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
