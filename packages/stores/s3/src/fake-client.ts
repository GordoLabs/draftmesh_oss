// ---------------------------------------------------------------------------
// An in-memory S3ObjectClient for tests: a Map of key → {body, etag} that
// honours If-Match / If-None-Match the way S3 does (412 on a mismatch, as a
// `precondition_failed` value). ETags are the quoted MD5 of the body, as S3
// gives for a single-part upload. `honourConditions = false` models an
// endpoint that silently ignores conditional headers; `beforePut` runs before
// each put is evaluated, so a test can slip another writer in.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { S3Object, S3ObjectClient, S3PutResult } from "./object-client.js";

export interface FakeS3ObjectClient extends S3ObjectClient {
  readonly objects: Map<string, S3Object>;
  /** Runs before each conditional put is evaluated (race injection). */
  beforePut?: (key: string) => void | Promise<void>;
  /** false = ignore If-Match/If-None-Match (an endpoint without conditional writes). Default true. */
  honourConditions: boolean;
}

const etagOf = (body: Uint8Array): string => `"${createHash("md5").update(body).digest("hex")}"`;

const FAKE_PAGE = 1000;

export function createFakeS3ObjectClient(): FakeS3ObjectClient {
  const objects = new Map<string, S3Object>();
  const fake: FakeS3ObjectClient = {
    objects,
    honourConditions: true,

    async get(key) {
      const hit = objects.get(key);
      return hit === undefined ? null : { body: new Uint8Array(hit.body), etag: hit.etag };
    },

    async put(key, body, cond): Promise<S3PutResult> {
      if (fake.beforePut !== undefined) await fake.beforePut(key);
      const held = objects.get(key);
      if (fake.honourConditions && cond !== null) {
        if ("ifNoneMatch" in cond && held !== undefined) return { ok: false, reason: "precondition_failed" };
        if ("ifMatch" in cond && (held === undefined || held.etag !== cond.ifMatch)) {
          return { ok: false, reason: "precondition_failed" };
        }
      }
      const copy = new Uint8Array(body);
      const etag = etagOf(copy);
      objects.set(key, { body: copy, etag });
      return { ok: true, etag };
    },

    async head(key) {
      const hit = objects.get(key);
      return hit === undefined ? null : { etag: hit.etag };
    },

    async list(prefix, continuation) {
      const keys = [...objects.keys()]
        .filter((k) => k.startsWith(prefix) && (continuation == null || k > continuation))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const page = keys.slice(0, FAKE_PAGE);
      return { keys: page, next: keys.length > page.length ? page[page.length - 1]! : null };
    },

    async delete(key) {
      objects.delete(key);
    },
  };
  return fake;
}
