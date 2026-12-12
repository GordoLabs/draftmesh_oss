// The KMS KeyWrapper against a fake KMSClient (no network, no Docker). The
// fake binds a wrapped DEK to its encryption context the way KMS does: the
// wrapped form is tag(16) ‖ (dek XOR ctxKey), tag = HMAC(ctxKey, dek), and a
// tag mismatch throws InvalidCiphertextException. So a DEK presented under
// another tenant's context fails authentication rather than returning 32
// wrong bytes.

import { describe, expect, it } from "vitest";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createKmsKeyWrapper, KMS_TENANT_CONTEXT_KEY } from "@draftmesh/server/store/kms-key-wrapper";
import type { KmsKeyWrapperOptions } from "@draftmesh/server/store/kms-key-wrapper";

// Structural stand-ins for the commands' inputs: the SDK lives in apps/server's
// dependency tree, not the root test tsconfig's (as in ses-email-sender.test.ts).
// The fake dispatches on the command's class name.
interface GenerateInput {
  KeyId?: string;
  KeySpec?: string;
  EncryptionContext?: Record<string, string>;
}
interface DecryptInput {
  CiphertextBlob?: Uint8Array;
  KeyId?: string;
  EncryptionContext?: Record<string, string>;
}
type KmsClientLike = NonNullable<KmsKeyWrapperOptions["client"]>;

const KEY_ARN = "arn:aws:kms:us-east-1:111122223333:key/0b6c8d0e-1111-2222-3333-444455556666";

interface FakeOptions {
  /** Override what GenerateDataKey / Decrypt answer, for the failure cases. */
  generateOverride?: (input: GenerateInput) => Record<string, unknown>;
  decryptOverride?: (input: DecryptInput) => Record<string, unknown>;
}

function kmsError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

function fakeKms(opts: FakeOptions = {}) {
  const masterKey = randomBytes(32);
  const calls: Array<{ kind: "generate" | "decrypt"; input: Record<string, unknown> }> = [];

  function contextKey(ctx: Record<string, string> | undefined): Buffer {
    if (ctx === undefined || ctx[KMS_TENANT_CONTEXT_KEY] === undefined) {
      // The IAM policy's `Null = false` condition.
      throw kmsError("AccessDeniedException", "encryption context draftmesh:tenant is required");
    }
    const canonical = JSON.stringify(Object.entries(ctx).sort(([a], [b]) => a.localeCompare(b)));
    return createHash("sha256").update(masterKey).update(canonical).digest();
  }

  const client = {
    async send(command: { constructor: { name: string }; input: unknown }): Promise<Record<string, unknown>> {
      const kind = command.constructor.name;
      if (kind === "GenerateDataKeyCommand") {
        const input = command.input as GenerateInput;
        calls.push({ kind: "generate", input: { ...input } });
        if (opts.generateOverride) return opts.generateOverride(input);
        const ck = contextKey(input.EncryptionContext);
        const dek = randomBytes(32);
        const tag = createHmac("sha256", ck).update(dek).digest().subarray(0, 16);
        const body = Buffer.alloc(32);
        for (let i = 0; i < 32; i++) body[i] = dek[i]! ^ ck[i]!;
        return {
          Plaintext: new Uint8Array(dek),
          CiphertextBlob: new Uint8Array(Buffer.concat([tag, body])),
          KeyId: KEY_ARN,
        };
      }
      if (kind === "DecryptCommand") {
        const input = command.input as DecryptInput;
        calls.push({ kind: "decrypt", input: { ...input } });
        if (opts.decryptOverride) return opts.decryptOverride(input);
        const ck = contextKey(input.EncryptionContext);
        const blob = Buffer.from(input.CiphertextBlob ?? new Uint8Array());
        if (blob.length !== 48) throw kmsError("InvalidCiphertextException", "bad blob");
        const dek = Buffer.alloc(32);
        for (let i = 0; i < 32; i++) dek[i] = blob[16 + i]! ^ ck[i]!;
        const tag = createHmac("sha256", ck).update(dek).digest().subarray(0, 16);
        if (!timingSafeEqual(tag, blob.subarray(0, 16))) {
          throw kmsError("InvalidCiphertextException", "context mismatch");
        }
        return { Plaintext: new Uint8Array(dek), KeyId: KEY_ARN };
      }
      throw new Error(`fake KMS: unexpected command ${kind}`);
    },
  };
  return { client: client as unknown as KmsClientLike, raw: client, calls };
}

function wrapperWith(fake: ReturnType<typeof fakeKms>) {
  return createKmsKeyWrapper({
    keyArn: KEY_ARN,
    region: "us-east-1",
    accessKeyId: "AKIAFAKEFAKEFAKE",
    secretAccessKey: "fake-secret",
    client: fake.client,
  });
}

describe("createKmsKeyWrapper", () => {
  it("GenerateDataKey names the key, AES_256 and the draftmesh:tenant context", async () => {
    const fake = fakeKms();
    const generated = await wrapperWith(fake).generateDek("TENANT_A");
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.kind).toBe("generate");
    expect(call.input["KeyId"]).toBe(KEY_ARN);
    expect(call.input["KeySpec"]).toBe("AES_256");
    expect(call.input["EncryptionContext"]).toEqual({ "draftmesh:tenant": "TENANT_A" });
    expect(Buffer.isBuffer(generated.plaintext)).toBe(true);
    expect(generated.plaintext.byteLength).toBe(32);
    expect(Buffer.isBuffer(generated.wrapped)).toBe(true);
    expect(generated.wrapped.byteLength).toBe(48);
    expect(generated.keyArn).toBe(KEY_ARN);
  });

  it("round-trips: unwrap under the same tenant returns the generated bytes, with KeyId and context on Decrypt", async () => {
    const fake = fakeKms();
    const wrapper = wrapperWith(fake);
    const generated = await wrapper.generateDek("TENANT_A");
    const opened = await wrapper.unwrap("TENANT_A", generated.wrapped, generated.keyArn);
    expect(opened.equals(generated.plaintext)).toBe(true);
    const decrypt = fake.calls[1]!;
    expect(decrypt.kind).toBe("decrypt");
    expect(decrypt.input["KeyId"]).toBe(KEY_ARN);
    expect(decrypt.input["EncryptionContext"]).toEqual({ "draftmesh:tenant": "TENANT_A" });
    expect(Buffer.from(decrypt.input["CiphertextBlob"] as Uint8Array).equals(generated.wrapped)).toBe(true);
  });

  it("a DEK wrapped for one tenant does not unwrap as another's", async () => {
    const fake = fakeKms();
    const wrapper = wrapperWith(fake);
    const generated = await wrapper.generateDek("TENANT_A");
    await expect(wrapper.unwrap("TENANT_B", generated.wrapped, generated.keyArn)).rejects.toThrow(
      /Decrypt failed \(InvalidCiphertextException\)/
    );
  });

  it("falls back to the configured key ARN when the response names no KeyId", async () => {
    const fake = fakeKms({
      generateOverride: () => ({ Plaintext: new Uint8Array(32).fill(7), CiphertextBlob: new Uint8Array(48) }),
    });
    const generated = await wrapperWith(fake).generateDek("TENANT_A");
    expect(generated.keyArn).toBe(KEY_ARN);
  });

  it("a GenerateDataKey response with no Plaintext throws", async () => {
    const fake = fakeKms({ generateOverride: () => ({ CiphertextBlob: new Uint8Array(48), KeyId: KEY_ARN }) });
    await expect(wrapperWith(fake).generateDek("TENANT_A")).rejects.toThrow(/returned no plaintext/);
  });

  it("a GenerateDataKey response with no CiphertextBlob throws", async () => {
    const fake = fakeKms({ generateOverride: () => ({ Plaintext: new Uint8Array(32), KeyId: KEY_ARN }) });
    await expect(wrapperWith(fake).generateDek("TENANT_A")).rejects.toThrow(/no ciphertext blob/);
  });

  it("a Decrypt response with no Plaintext throws", async () => {
    const fake = fakeKms({ decryptOverride: () => ({ KeyId: KEY_ARN }) });
    await expect(wrapperWith(fake).unwrap("TENANT_A", new Uint8Array(48), KEY_ARN)).rejects.toThrow(
      /Decrypt returned no plaintext/
    );
  });

  it("a key of the wrong length throws, from either command", async () => {
    const short = fakeKms({
      generateOverride: () => ({ Plaintext: new Uint8Array(16), CiphertextBlob: new Uint8Array(48), KeyId: KEY_ARN }),
      decryptOverride: () => ({ Plaintext: new Uint8Array(31), KeyId: KEY_ARN }),
    });
    const wrapper = wrapperWith(short);
    await expect(wrapper.generateDek("TENANT_A")).rejects.toThrow(/16-byte key, expected 32/);
    await expect(wrapper.unwrap("TENANT_A", new Uint8Array(48), KEY_ARN)).rejects.toThrow(/31-byte key, expected 32/);
  });

  it("the fake enforces the policy: a context-less Decrypt is refused (the wrapper never sends one)", async () => {
    const fake = fakeKms();
    class DecryptCommand {
      constructor(readonly input: DecryptInput) {}
    }
    await expect(
      fake.raw.send(new DecryptCommand({ CiphertextBlob: new Uint8Array(48), KeyId: KEY_ARN }))
    ).rejects.toThrow(/draftmesh:tenant is required/);
    // and the wrapper itself always attaches it, so an empty tenant id is refused before KMS
    await expect(wrapperWith(fake).generateDek("")).rejects.toThrow(/tenant id is empty/);
  });

  it("no thrown message carries key bytes", async () => {
    const fake = fakeKms();
    const wrapper = wrapperWith(fake);
    const generated = await wrapper.generateDek("TENANT_A");
    const err: unknown = await wrapper.unwrap("TENANT_B", generated.wrapped, KEY_ARN).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).not.toContain(generated.plaintext.toString("hex"));
    expect(message).not.toContain(generated.plaintext.toString("base64"));
  });
});
