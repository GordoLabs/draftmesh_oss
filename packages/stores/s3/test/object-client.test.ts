// The AWS-SDK S3ObjectClient over a fake S3Client that dispatches on the
// command class name (as the real client would): condition headers, error
// mapping, client config resolution, and that no SDK message text (which may
// carry a secret) reaches a thrown error.
import { describe, expect, it } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import { S3ClientError, createAwsS3ObjectClient, resolveS3Endpoint, s3ClientConfig } from "../src/object-client.js";

interface FakeCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
}

function s3Error(name: string, status: number, message = name): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
}

function fakeSdk(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client = {
    async send(command: FakeCommand): Promise<unknown> {
      const name = command.constructor.name;
      calls.push({ name, input: command.input });
      return answer(name, command.input);
    },
  } as unknown as S3Client;
  return { client, calls };
}

const open = (client: S3Client) =>
  createAwsS3ObjectClient({ bucket: "b", region: "us-east-1", endpoint: null, forcePathStyle: false, client });

const body = new Uint8Array([1, 2, 3]);

describe("createAwsS3ObjectClient — put conditions", () => {
  it("maps ifMatch / ifNoneMatch to IfMatch / IfNoneMatch and omits both for null", async () => {
    const { client, calls } = fakeSdk(() => ({ ETag: '"e1"' }));
    const c = open(client);
    expect(await c.put("k1", body, { ifMatch: '"abc"' })).toEqual({ ok: true, etag: '"e1"' });
    await c.put("k2", body, { ifNoneMatch: "*" });
    await c.put("k3", body, null);
    expect(calls.map((x) => x.name)).toEqual(["PutObjectCommand", "PutObjectCommand", "PutObjectCommand"]);
    expect(calls[0]!.input).toMatchObject({ Bucket: "b", Key: "k1", IfMatch: '"abc"' });
    expect(calls[0]!.input).not.toHaveProperty("IfNoneMatch");
    expect(calls[1]!.input).toMatchObject({ Key: "k2", IfNoneMatch: "*" });
    expect(calls[1]!.input).not.toHaveProperty("IfMatch");
    expect(calls[2]!.input).not.toHaveProperty("IfMatch");
    expect(calls[2]!.input).not.toHaveProperty("IfNoneMatch");
  });

  it("412 PreconditionFailed and 409 ConditionalRequestConflict → precondition_failed", async () => {
    for (const err of [s3Error("PreconditionFailed", 412), s3Error("ConditionalRequestConflict", 409), s3Error("Unknown", 412)]) {
      const { client } = fakeSdk(() => {
        throw err;
      });
      expect(await open(client).put("k", body, { ifNoneMatch: "*" })).toEqual({ ok: false, reason: "precondition_failed" });
    }
  });

  it("other errors are rethrown with the SDK name only — a secret in the SDK message never reaches it", async () => {
    const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYSECRETKEY";
    const { client } = fakeSdk(() => {
      throw s3Error("SignatureDoesNotMatch", 403, `The signature we calculated using ${secret} does not match (RequestId: ABC123)`);
    });
    const err = await open(client).put("k", body, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3ClientError);
    expect((err as S3ClientError).sdkName).toBe("SignatureDoesNotMatch");
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message).not.toContain("ABC123");
    expect(String((err as Error).stack)).not.toContain(secret);
    // A 409 that is NOT a conditional conflict is not a lost race.
    const other = fakeSdk(() => {
      throw s3Error("OperationAborted", 409);
    });
    await expect(open(other.client).put("k", body, { ifNoneMatch: "*" })).rejects.toBeInstanceOf(S3ClientError);
  });
});

describe("createAwsS3ObjectClient — transport failures", () => {
  const reset = () => Object.assign(new Error("read ECONNRESET"), { name: "TimeoutError", code: "ECONNRESET", $metadata: {} });

  it("a reset connection is retried and the put lands", async () => {
    let n = 0;
    const { client, calls } = fakeSdk(() => {
      if (++n <= 2) throw reset();
      return { ETag: '"ok"' };
    });
    expect(await open(client).put("k", body, { ifNoneMatch: "*" })).toEqual({ ok: true, etag: '"ok"' });
    expect(calls).toHaveLength(3);
  });

  it("a persistent transport failure is thrown after a bounded number of attempts; an HTTP error is not retried", async () => {
    const dead = fakeSdk(() => {
      throw reset();
    });
    await expect(open(dead.client).get("k")).rejects.toMatchObject({ sdkName: "TimeoutError" });
    expect(dead.calls).toHaveLength(5);
    const denied = fakeSdk(() => {
      throw s3Error("AccessDenied", 403);
    });
    await expect(open(denied.client).get("k")).rejects.toMatchObject({ sdkName: "AccessDenied" });
    expect(denied.calls).toHaveLength(1);
  });
});

describe("createAwsS3ObjectClient — get / head / list / delete", () => {
  it("get returns bytes and the ETag with its quotes; NoSuchKey → null; NoSuchBucket throws", async () => {
    const { client } = fakeSdk((_name, input) => {
      if (input.Key === "gone") throw s3Error("NoSuchKey", 404);
      if (input.Key === "nobucket") throw s3Error("NoSuchBucket", 404);
      return { ETag: '"tag"', Body: { transformToByteArray: async () => new Uint8Array([9, 8]) } };
    });
    const c = open(client);
    const got = await c.get("k");
    expect(got?.etag).toBe('"tag"');
    expect([...got!.body]).toEqual([9, 8]);
    expect(await c.get("gone")).toBeNull();
    await expect(c.get("nobucket")).rejects.toMatchObject({ sdkName: "NoSuchBucket" });
  });

  it("head: NotFound → null, else the etag", async () => {
    const { client } = fakeSdk((_name, input) => {
      if (input.Key === "gone") throw s3Error("NotFound", 404);
      return { ETag: '"h"' };
    });
    expect(await open(client).head("gone")).toBeNull();
    expect(await open(client).head("k")).toEqual({ etag: '"h"' });
  });

  it("list pages with ContinuationToken; delete of a missing key is success", async () => {
    const { client, calls } = fakeSdk((name, input) => {
      if (name === "DeleteObjectCommand") throw s3Error("NoSuchKey", 404);
      if (input.ContinuationToken === undefined) {
        return { Contents: [{ Key: "p/a" }], IsTruncated: true, NextContinuationToken: "t1" };
      }
      return { IsTruncated: false };
    });
    const c = open(client);
    expect(await c.list("p/")).toEqual({ keys: ["p/a"], next: "t1" });
    expect(await c.list("p/", "t1")).toEqual({ keys: [], next: null });
    expect(calls[1]!.input).toMatchObject({ Prefix: "p/", ContinuationToken: "t1" });
    await expect(c.delete("x")).resolves.toBeUndefined();
  });
});

describe("client configuration", () => {
  const loc = { region: null, endpoint: null, forcePathStyle: null };

  it("region: location → AWS_REGION → us-east-1", () => {
    expect(resolveS3Endpoint(loc, {}).region).toBe("us-east-1");
    expect(resolveS3Endpoint(loc, { AWS_REGION: "eu-west-2" }).region).toBe("eu-west-2");
    expect(resolveS3Endpoint({ ...loc, region: "ap-south-1" }, { AWS_REGION: "eu-west-2" }).region).toBe("ap-south-1");
  });

  it("endpoint: location → DRAFTMESH_S3_ENDPOINT → none; forcePathStyle defaults to endpoint-set", () => {
    expect(resolveS3Endpoint(loc, {})).toMatchObject({ endpoint: null, forcePathStyle: false });
    expect(resolveS3Endpoint(loc, { DRAFTMESH_S3_ENDPOINT: "http://env:9000" })).toMatchObject({
      endpoint: "http://env:9000",
      forcePathStyle: true,
    });
    expect(
      resolveS3Endpoint({ ...loc, endpoint: "http://loc:9000" }, { DRAFTMESH_S3_ENDPOINT: "http://env:9000" })
    ).toMatchObject({ endpoint: "http://loc:9000", forcePathStyle: true });
    expect(resolveS3Endpoint({ ...loc, endpoint: "http://loc:9000", forcePathStyle: false }, {}).forcePathStyle).toBe(false);
    expect(resolveS3Endpoint({ ...loc, forcePathStyle: true }, {}).forcePathStyle).toBe(true);
  });

  it("credentials come from env only when both key variables are set", () => {
    expect(s3ClientConfig(loc, {})).not.toHaveProperty("credentials");
    expect(s3ClientConfig(loc, { AWS_ACCESS_KEY_ID: "AKIA1" })).not.toHaveProperty("credentials");
    expect(s3ClientConfig(loc, { AWS_SECRET_ACCESS_KEY: "s" })).not.toHaveProperty("credentials");
    expect(s3ClientConfig(loc, { AWS_ACCESS_KEY_ID: "AKIA1", AWS_SECRET_ACCESS_KEY: "s" }).credentials).toEqual({
      accessKeyId: "AKIA1",
      secretAccessKey: "s",
    });
    expect(
      s3ClientConfig(loc, { AWS_ACCESS_KEY_ID: "AKIA1", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t" }).credentials
    ).toEqual({ accessKeyId: "AKIA1", secretAccessKey: "s", sessionToken: "t" });
    expect(s3ClientConfig({ ...loc, endpoint: "http://m:9000" }, {})).toMatchObject({
      endpoint: "http://m:9000",
      forcePathStyle: true,
      region: "us-east-1",
    });
  });
});
