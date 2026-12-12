// ---------------------------------------------------------------------------
// `@draftmesh/store-s3`: a workspace kept in an S3-compatible bucket
// (`s3://bucket/prefix`). Implements the kit's `S3AdapterModule`.
//
// Opening probes that the endpoint enforces conditional writes — the store's
// only defence against two writers overwriting each other — and refuses
// (`unsupported`) an endpoint that silently ignores them. Messages name the
// bucket only: never a key, an endpoint credential or the SDK's own text.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { OpenedStore, S3Location, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createCommitGraphBackend } from "@draftmesh/store-kit/commit-graph";
import type { KeyedMutex } from "@draftmesh/store-kit/mutex";
import { S3ClientError, createAwsS3ObjectClient, resolveS3Endpoint, s3ClientConfig } from "./object-client.js";
import type { S3ObjectClient } from "./object-client.js";
import { createS3Layer, s3Key } from "./s3-layer.js";

export * from "./object-client.js";
export * from "./fake-client.js";
export * from "./s3-layer.js";

const DEFAULT_HEAD_CACHE_MS = 1000;

function unsupported(bucket: string): StoreOpenError {
  return new StoreOpenError(
    `The S3 endpoint for ${bucket} does not enforce conditional writes (If-Match / If-None-Match); DraftMesh needs them so concurrent saves cannot overwrite each other.`,
    "unsupported"
  );
}

/** A probe-time SDK failure as a StoreOpenError naming the bucket only. */
function probeError(err: unknown, bucket: string): StoreOpenError {
  if (err instanceof StoreOpenError) return err;
  const name = err instanceof S3ClientError ? err.sdkName : undefined;
  const status = err instanceof S3ClientError ? err.status : undefined;
  if (name === "AccessDenied" || name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch" || name === "Forbidden" ||
    name === "CredentialsProviderError" || status === 401 || status === 403) {
    return new StoreOpenError(
      `The S3 endpoint refused the credentials for ${bucket}; set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to a key that can read and write it.`,
      "unauthorized"
    );
  }
  if (name === "NoSuchBucket") {
    return new StoreOpenError(`The S3 bucket ${bucket} was not found; create it first.`, "not_found");
  }
  if (name === "NotImplemented" || status === 501) return unsupported(bucket);
  return new StoreOpenError(`The S3 endpoint for ${bucket} could not be reached; try again later.`, "unreachable");
}

function validPrefix(prefix: string): boolean {
  if (prefix === "") return true;
  return prefix.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** The conditional-write probe: create-only twice, then a mismatched If-Match, all on one scratch key. */
async function probeConditionalWrites(client: S3ObjectClient, location: S3Location): Promise<void> {
  const key = s3Key(location.prefix, `.probe/${randomUUID()}`);
  const enc = new TextEncoder();
  let enforced = true;
  try {
    const first = await client.put(key, enc.encode("probe"), { ifNoneMatch: "*" });
    // The key is fresh: a refusal can only be our own retried create that already landed.
    if (!first.ok && (await client.head(key)) === null) enforced = false;
    else {
      const again = await client.put(key, enc.encode("probe"), { ifNoneMatch: "*" });
      if (again.ok) enforced = false;
      const mismatch = await client.put(key, enc.encode("x"), { ifMatch: '"0000"' });
      if (mismatch.ok) enforced = false;
    }
  } catch (err) {
    await client.delete(key).catch(() => undefined);
    throw probeError(err, location.bucket);
  }
  try {
    await client.delete(key);
  } catch (err) {
    throw probeError(err, location.bucket);
  }
  if (!enforced) throw unsupported(location.bucket);
}

export async function openS3StoreWithClient(input: {
  location: S3Location;
  ctx: StoreOpenContext;
  client: S3ObjectClient;
  headCacheMs?: number;
  mutex?: KeyedMutex;
  /** Released by close() (openS3Store: destroys the SDK client). */
  onClose?: () => void;
}): Promise<OpenedStore> {
  const { location, ctx, client } = input;
  if (!validPrefix(location.prefix)) {
    throw new StoreOpenError(`The S3 location in ${location.bucket} has an invalid prefix.`, "misconfigured");
  }
  await probeConditionalWrites(client, location);

  const layer = createS3Layer({ client, prefix: location.prefix, log: ctx.log });
  const backend = createCommitGraphBackend({
    layer,
    lockKey: `s3:${location.bucket}/${location.prefix}`,
    headCacheMs: input.headCacheMs ?? DEFAULT_HEAD_CACHE_MS,
    log: ctx.log,
    ...(input.mutex !== undefined ? { mutex: input.mutex } : {}),
    hooks: location.mirror ? { afterPublish: (commit, tip) => layer.mirrorCommit(commit, tip) } : {},
  });
  let closed = false;
  return {
    backend,
    async close() {
      if (closed) return;
      closed = true;
      input.onClose?.();
    },
  };
}

export async function openS3Store(input: {
  location: S3Location;
  ctx: StoreOpenContext;
  /** Test seam: a write mutex other than the process one (two handles as two "processes"). */
  mutex?: KeyedMutex;
}): Promise<OpenedStore> {
  const { location, ctx } = input;
  const sdk = new S3Client(s3ClientConfig(location, ctx.env));
  const { region, endpoint, forcePathStyle } = resolveS3Endpoint(location, ctx.env);
  const client = createAwsS3ObjectClient({ bucket: location.bucket, region, endpoint, forcePathStyle, client: sdk });
  try {
    return await openS3StoreWithClient({
      location,
      ctx,
      client,
      onClose: () => sdk.destroy(),
      ...(input.mutex !== undefined ? { mutex: input.mutex } : {}),
    });
  } catch (err) {
    sdk.destroy();
    throw err;
  }
}
