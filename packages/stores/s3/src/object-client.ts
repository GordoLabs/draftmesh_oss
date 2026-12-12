// ---------------------------------------------------------------------------
// The narrow bucket seam the S3 store is built on (p3-interfaces §6). The
// engine's BlobStore has no conditional put, and conditional writes (If-Match
// on HEAD's ETag, If-None-Match "*" for create-only objects) are the whole of
// the S3 store's multi-writer safety, so this seam exposes them directly.
//
// Errors: a lost precondition is a value (`precondition_failed`), never an
// exception. Every other SDK failure is rethrown as an `S3ClientError` that
// carries ONLY the SDK error name and HTTP status — the SDK's own message can
// echo request ids, keys or (from a misbehaving endpoint) credentials, so it is
// never copied.
// ---------------------------------------------------------------------------

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import type { S3Location } from "@draftmesh/store-kit/adapter";

export interface S3Object {
  body: Uint8Array;
  etag: string;
}
export type S3PutCondition = { ifMatch: string } | { ifNoneMatch: "*" } | null;
export type S3PutResult = { ok: true; etag: string } | { ok: false; reason: "precondition_failed" };
export interface S3ObjectClient {
  get(key: string): Promise<S3Object | null>; // 404 / NoSuchKey → null
  put(key: string, body: Uint8Array, cond: S3PutCondition): Promise<S3PutResult>; // 412 → precondition_failed
  head(key: string): Promise<{ etag: string } | null>; // 404 → null
  list(prefix: string, continuation?: string | null): Promise<{ keys: string[]; next: string | null }>;
  delete(key: string): Promise<void>; // 404 is success
}

/** An SDK failure with everything but its name and status dropped. */
export class S3ClientError extends Error {
  constructor(
    readonly operation: string,
    readonly sdkName: string,
    readonly status: number | undefined
  ) {
    super(`s3: ${operation} failed (${sdkName}${status === undefined ? "" : `, HTTP ${status}`})`);
    this.name = "S3ClientError";
  }
}

function httpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("$metadata" in err)) return undefined;
  const meta = (err as { $metadata?: unknown }).$metadata;
  if (typeof meta !== "object" || meta === null) return undefined;
  const status = (meta as { httpStatusCode?: unknown }).httpStatusCode;
  return typeof status === "number" ? status : undefined;
}

/** The SDK error name, reduced to a safe token (it is the only text that reaches a message). */
function errName(err: unknown): string {
  const raw =
    typeof err === "object" && err !== null && "name" in err && typeof (err as { name: unknown }).name === "string"
      ? (err as { name: string }).name
      : "UnknownError";
  const code =
    typeof err === "object" && err !== null && "code" in err && typeof (err as { code: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined;
  // Node network errors are plain `Error`s whose `code` says what happened (ECONNREFUSED, ENOTFOUND, ...).
  const picked = raw === "Error" && code !== undefined ? code : raw;
  return /^[A-Za-z0-9_.-]{1,64}$/.test(picked) ? picked : "UnknownError";
}

function wrap(operation: string, err: unknown): S3ClientError {
  return new S3ClientError(operation, errName(err), httpStatus(err));
}

/** 412 PreconditionFailed, or 409 ConditionalRequestConflict (S3's answer to concurrent conditional writes). */
function isPreconditionFailed(err: unknown): boolean {
  const name = errName(err);
  return name === "PreconditionFailed" || name === "ConditionalRequestConflict" || httpStatus(err) === 412;
}

/** A missing OBJECT. A missing bucket is a 404 too, and must never read as "no object". */
function isMissingObject(err: unknown): boolean {
  const name = errName(err);
  if (name === "NoSuchBucket") return false;
  return name === "NoSuchKey" || name === "NotFound" || httpStatus(err) === 404;
}

/**
 * A transport failure: no HTTP answer at all (connection reset, socket timeout)
 * or MinIO's 499 "client disconnected". Seen in bursts on keep-alive sockets
 * after early 412 answers.
 */
function isTransportError(err: unknown): boolean {
  const status = httpStatus(err);
  return status === undefined || status === 499;
}

const TRANSPORT_RETRIES = 4;

/**
 * Every call this client makes is safe to repeat: GET/HEAD/LIST/DELETE are
 * idempotent, unconditional puts write the same bytes again, and a repeated
 * conditional put that already landed answers precondition_failed — which the
 * S3 layer resolves (create-only objects compare bytes; HEAD re-reads itself).
 */
async function withTransportRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= TRANSPORT_RETRIES || !isTransportError(err) || isPreconditionFailed(err)) throw err;
      await new Promise((r) => setTimeout(r, 20 * 2 ** attempt + Math.floor(Math.random() * 20)));
    }
  }
}

const blank = (v: string | undefined): string | undefined => (v === undefined || v === "" ? undefined : v);

/** Region, endpoint and path style as the store resolves them (location → env → default). */
export function resolveS3Endpoint(
  location: Pick<S3Location, "region" | "endpoint" | "forcePathStyle">,
  env: Readonly<Record<string, string | undefined>>
): { region: string; endpoint: string | null; forcePathStyle: boolean } {
  const region = location.region ?? blank(env.AWS_REGION) ?? "us-east-1";
  const endpoint = location.endpoint ?? blank(env.DRAFTMESH_S3_ENDPOINT) ?? null;
  const forcePathStyle = location.forcePathStyle ?? endpoint !== null;
  return { region, endpoint, forcePathStyle };
}

/**
 * The SDK config for a location. Static credentials come from `env` only when
 * BOTH key variables are set; otherwise the SDK's default provider chain
 * (profiles, instance roles, ...) is left to find them. Never logged.
 */
export function s3ClientConfig(
  location: Pick<S3Location, "region" | "endpoint" | "forcePathStyle">,
  env: Readonly<Record<string, string | undefined>>
): S3ClientConfig {
  const { region, endpoint, forcePathStyle } = resolveS3Endpoint(location, env);
  const accessKeyId = blank(env.AWS_ACCESS_KEY_ID);
  const secretAccessKey = blank(env.AWS_SECRET_ACCESS_KEY);
  const sessionToken = blank(env.AWS_SESSION_TOKEN);
  return {
    region,
    ...(endpoint !== null ? { endpoint } : {}),
    forcePathStyle,
    ...(accessKeyId !== undefined && secretAccessKey !== undefined
      ? { credentials: { accessKeyId, secretAccessKey, ...(sessionToken !== undefined ? { sessionToken } : {}) } }
      : {}),
  };
}

export function createAwsS3ObjectClient(opts: {
  bucket: string;
  region: string;
  endpoint: string | null;
  forcePathStyle: boolean;
  client?: S3Client; // test seam
}): S3ObjectClient {
  const client =
    opts.client ??
    new S3Client({
      region: opts.region,
      ...(opts.endpoint !== null ? { endpoint: opts.endpoint } : {}),
      forcePathStyle: opts.forcePathStyle,
    });
  const Bucket = opts.bucket;

  return {
    async get(key) {
      let out;
      try {
        out = await withTransportRetry(() => client.send(new GetObjectCommand({ Bucket, Key: key })));
      } catch (err) {
        if (isMissingObject(err)) return null;
        throw wrap("GetObject", err);
      }
      if (out.Body === undefined) throw new S3ClientError("GetObject", "EmptyBody", undefined);
      let body: Uint8Array;
      try {
        body = new Uint8Array(await out.Body.transformToByteArray());
      } catch (err) {
        throw wrap("GetObject", err);
      }
      return { body, etag: out.ETag ?? "" };
    },

    async put(key, body, cond) {
      try {
        const out = await withTransportRetry(() =>
          client.send(
            new PutObjectCommand({
              Bucket,
              Key: key,
              Body: body,
              ContentLength: body.byteLength,
              ...(cond !== null && "ifMatch" in cond ? { IfMatch: cond.ifMatch } : {}),
              ...(cond !== null && "ifNoneMatch" in cond ? { IfNoneMatch: cond.ifNoneMatch } : {}),
            })
          )
        );
        return { ok: true, etag: out.ETag ?? "" };
      } catch (err) {
        if (isPreconditionFailed(err)) return { ok: false, reason: "precondition_failed" };
        throw wrap("PutObject", err);
      }
    },

    async head(key) {
      try {
        const out = await withTransportRetry(() => client.send(new HeadObjectCommand({ Bucket, Key: key })));
        return { etag: out.ETag ?? "" };
      } catch (err) {
        if (isMissingObject(err)) return null;
        throw wrap("HeadObject", err);
      }
    },

    async list(prefix, continuation) {
      try {
        const out = await withTransportRetry(() =>
          client.send(
            new ListObjectsV2Command({
              Bucket,
              Prefix: prefix,
              ...(continuation !== undefined && continuation !== null ? { ContinuationToken: continuation } : {}),
            })
          )
        );
        const keys = (out.Contents ?? []).map((o) => o.Key).filter((k): k is string => typeof k === "string");
        const next =
          out.IsTruncated === true && typeof out.NextContinuationToken === "string" ? out.NextContinuationToken : null;
        return { keys, next };
      } catch (err) {
        throw wrap("ListObjectsV2", err);
      }
    },

    async delete(key) {
      try {
        await withTransportRetry(() => client.send(new DeleteObjectCommand({ Bucket, Key: key })));
      } catch (err) {
        if (isMissingObject(err)) return;
        throw wrap("DeleteObject", err);
      }
    },
  };
}
