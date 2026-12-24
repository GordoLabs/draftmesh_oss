import { generateKeyPairSync, randomBytes } from "node:crypto";

// Built by hand from Node's DER exports: ssh2's generator also depends on crypto features that
// Electron's BoringSSL lacks.

const COMMENT = "draftmesh-deployer";
const MAGIC = "openssh-key-v1\0";
const LABEL = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
/** Magic, cipher "none", kdf "none", empty kdf options, key count: then comes the public blob. */
const PUBLIC_BLOB_AT = MAGIC.length + 8 + 8 + 4 + 4;

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function str(value: string | Buffer): Buffer {
  const body = Buffer.from(value as string);
  return Buffer.concat([u32(body.length), body]);
}

/** A new ed25519 private key in OpenSSH format, unencrypted. */
export function generatePrivateKey(): string {
  const der = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  // Both encodings end with the raw 32-byte value.
  const pub = der.publicKey.subarray(-32);
  const seed = der.privateKey.subarray(-32);
  const check = randomBytes(4);
  const secret = [check, check, str("ssh-ed25519"), str(pub), str(Buffer.concat([seed, pub])), str(COMMENT)];
  let body = Buffer.concat(secret);
  const pad = (8 - (body.length % 8)) % 8;
  body = Buffer.concat([body, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const all = Buffer.concat([
    Buffer.from(MAGIC, "latin1"), str("none"), str("none"), str(""), u32(1),
    str(Buffer.concat([str("ssh-ed25519"), str(pub)])),
    str(body),
  ]);
  const lines = all.toString("base64").match(/.{1,70}/g) ?? [];
  return [`-----BEGIN ${LABEL}-----`, ...lines, `-----END ${LABEL}-----`, ""].join("\n");
}

/** The authorized_keys line for a key generatePrivateKey made. */
export function publicKeyLine(privateKey: string): string {
  const raw = Buffer.from(privateKey.replace(/-----[^\n]*-----/g, ""), "base64");
  const start = PUBLIC_BLOB_AT + 4;
  const blob = raw.subarray(start, start + raw.readUInt32BE(PUBLIC_BLOB_AT));
  return `ssh-ed25519 ${blob.toString("base64")} ${COMMENT}`;
}
