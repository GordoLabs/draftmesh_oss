// A MinIO for the S3 store's Docker suites. Lives in the package so
// `@aws-sdk/client-s3` resolves; root tests import it by relative path.
//
// Default: a fresh MinIO testcontainer (pinned 2025-04-22 release) with one
// bucket. The image is bitnamilegacy/minio: minio/minio and quay.io/minio
// no longer serve anonymous pulls. DM_TEST_MINIO_IMAGE overrides it (an image
// with the upstream entrypoint gets `server /data` as its command). Opt-in: DM_TEST_S3_ENDPOINT (+ DM_TEST_S3_ACCESS_KEY_ID,
// DM_TEST_S3_SECRET_ACCESS_KEY, DM_TEST_S3_BUCKET) points at an existing
// S3-compatible endpoint instead; the bucket is created if missing.
import { randomBytes } from "node:crypto";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { GenericContainer, Wait } from "testcontainers";

export const MINIO_IMAGE = "bitnamilegacy/minio:2025.4.22";

export interface TestMinio {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  stop(): Promise<void>;
}

async function createBucket(endpoint: string, accessKeyId: string, secretAccessKey: string, bucket: string): Promise<void> {
  const client = new S3Client({
    region: "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
  } finally {
    client.destroy();
  }
}

export async function startMinio(): Promise<TestMinio> {
  const external = process.env["DM_TEST_S3_ENDPOINT"];
  if (external !== undefined && external !== "") {
    const accessKeyId = process.env["DM_TEST_S3_ACCESS_KEY_ID"] ?? "";
    const secretAccessKey = process.env["DM_TEST_S3_SECRET_ACCESS_KEY"] ?? "";
    const bucket = process.env["DM_TEST_S3_BUCKET"] ?? `dm-test-${randomBytes(4).toString("hex")}`;
    await createBucket(external, accessKeyId, secretAccessKey, bucket);
    return { endpoint: external, accessKeyId, secretAccessKey, bucket, stop: async () => {} };
  }
  const accessKeyId = "dmtestaccess";
  const secretAccessKey = randomBytes(16).toString("hex");
  const image = process.env["DM_TEST_MINIO_IMAGE"] || MINIO_IMAGE;
  let def = new GenericContainer(image);
  // The bitnami image starts the server from its own entrypoint; upstream images need the command.
  if (!image.includes("bitnami")) def = def.withCommand(["server", "/data"]);
  const container = await def
    .withEnvironment({ MINIO_ROOT_USER: accessKeyId, MINIO_ROOT_PASSWORD: secretAccessKey })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp("/minio/health/ready", 9000).forStatusCode(200))
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(9000)}`;
  const bucket = "draftmesh-test";
  await createBucket(endpoint, accessKeyId, secretAccessKey, bucket);
  return {
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket,
    stop: async () => {
      await container.stop();
    },
  };
}

