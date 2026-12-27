// Encrypts what a Deployer server keeps: AES-256-GCM with a key from a file.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { SecretBox } from "../shared/internal";
import { ConfigProblem } from "./config";

const VERSION = 1;
const IV = 12;
const TAG = 16;

export function createBox(key: Buffer): SecretBox {
  return {
    available: () => true,
    encrypt(plain) {
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const sealed = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.of(VERSION), iv, cipher.getAuthTag(), sealed]);
    },
    decrypt(sealed) {
      if (sealed[0] !== VERSION || sealed.length < 1 + IV + TAG) throw new Error("Not something this Deployer encrypted");
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(1, 1 + IV), { authTagLength: TAG });
      decipher.setAuthTag(sealed.subarray(1 + IV, 1 + IV + TAG));
      return Buffer.concat([decipher.update(sealed.subarray(1 + IV + TAG)), decipher.final()]).toString("utf8");
    },
  };
}

/** The key in `path`: 32 bytes as base64. With `create`, a missing file is made first. */
export function readKey(path: string, create: boolean): Buffer {
  if (create && !existsSync(path)) {
    writeFileSync(path, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch {
    throw new ConfigProblem(`The key file ${path} could not be read.`);
  }
  const key = Buffer.from(text, "base64");
  if (key.length !== 32) throw new ConfigProblem(`The key file ${path} must hold 32 random bytes, written as base64.`);
  return key;
}
