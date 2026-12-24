import { createHash } from "node:crypto";
import ssh2 from "ssh2";
import type { Client as SshClient, ClientChannel, KexAlgorithm } from "ssh2";
import { DeployError, type ExecResult, type Ssh, type SshTarget } from "../shared/internal";
import type { UserError } from "../shared/contract";

const CONNECT_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 60_000;
/** Kept per stream; the end of a log is the useful part. */
const OUTPUT_LIMIT = 256 * 1024;

export type SshErrorKind = "unreachable" | "auth" | "hostKey" | "timeout" | "key";

export class SshError extends DeployError {
  readonly kind: SshErrorKind;
  constructor(kind: SshErrorKind, user: UserError, options?: { cause?: unknown }) {
    super(user, options);
    this.name = "SshError";
    this.kind = kind;
  }
}

export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}
export type Exec = (command: string, options?: ExecOptions) => Promise<ExecResult>;

/** The way OpenSSH prints a host key: SHA256 of the key blob, base64 without padding. */
export function fingerprintOf(keyBlob: Buffer): string {
  return `SHA256:${createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "")}`;
}

/** Throws unless `privateKey` can be used with `passphrase`. Nothing leaves this computer. */
export function checkPrivateKey(privateKey: string, passphrase?: string): void {
  const parsed = ssh2.utils.parseKey(privateKey, passphrase || undefined);
  if (!(parsed instanceof Error)) {
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key?.isPrivateKey()) return;
    throw new SshError("key", {
      title: "That file is a public key",
      hint: "Choose the private key instead: usually the file with the same name but without .pub at the end.",
    });
  }
  if (/no passphrase given/i.test(parsed.message)) {
    throw new SshError("key", {
      title: "This key file is protected by a passphrase",
      hint: "Enter the passphrase of the key file, then try again.",
    });
  }
  // With a passphrase given, a key that decrypts to nonsense means the passphrase is wrong.
  if (passphrase && !/unsupported/i.test(parsed.message)) {
    throw new SshError("key", {
      title: "The passphrase does not open this key file",
      hint: "Check the passphrase of the key file, then try again.",
    });
  }
  throw new SshError("key", {
    title: "This file is not a private key the app can read",
    hint: "Choose a private key file, such as id_ed25519 or a file ending in .pem. A newer PuTTY key file (.ppk) has to be converted first, in the Conversions menu of PuTTY's key generator.",
    detail: parsed.message,
  });
}

function connectionError(error: Error & { level?: string; code?: unknown }): SshError {
  const options = { cause: error };
  if (error.level === "client-authentication") {
    return new SshError("auth", {
      title: "The server did not accept the user name, password or key",
      hint: "Check the user name and the password or key file. Some servers turn off password sign-in, or refuse it for root; use a key file there.",
    }, options);
  }
  if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
    return new SshError("unreachable", {
      title: "The server's name could not be found",
      hint: "Check the server address for typing mistakes and check your internet connection, or enter its IP address.",
      detail: error.message,
    }, options);
  }
  return new SshError("unreachable", {
    title: "The server cannot be reached",
    hint: "Check the address and the port, and that the server is running. Its firewall may be closed to this computer's address, and some office networks block remote access.",
    detail: error.message,
  }, options);
}

const hostKeyChanged = (): SshError =>
  new SshError("hostKey", {
    title: "The server's identity has changed",
    hint: "It does not identify itself with the key this app trusted before, so nothing was sent to it. This is expected only if the server was reinstalled. Otherwise, ask the server's administrator before you continue.",
  });

const connectionLost = (detail?: string): SshError =>
  new SshError("unreachable", {
    title: "The connection to the server was lost",
    hint: "Check your internet connection, then try again.",
    ...(detail ? { detail } : {}),
  });

export const passwordExpired = (): SshError =>
  new SshError("auth", {
    title: "The server wants a new password first",
    hint: "The password for this user has expired. Set a new one in your server provider's web console, then try again with it.",
  });

type HostKeyVerifier = (fingerprint: string) => boolean;

/** Resolves once signed in. Rejects with an SshError, or the signal's reason. */
function open(target: SshTarget, verify: HostKeyVerifier, signal?: AbortSignal): Promise<SshClient> {
  signal?.throwIfAborted();
  if ("privateKey" in target.auth) checkPrivateKey(target.auth.privateKey, target.auth.passphrase);
  const client = new ssh2.Client();
  return new Promise((resolve, reject) => {
    let refused = false;
    let settled = false;
    const settle = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (error === undefined) return resolve(client);
      client.destroy();
      reject(error);
    };
    const onAbort = (): void => settle(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("ready", () => settle());
    // Stays attached for good: a late socket error without a listener would end the app.
    client.on("error", (error) => settle(refused ? hostKeyChanged() : connectionError(error)));
    client.on("close", () => settle(refused ? hostKeyChanged() : connectionLost()));
    client.on("change password", () => settle(passwordExpired()));
    const { auth } = target;
    if ("password" in auth) {
      // Only hidden prompts get the password; a visible one asks for something else.
      client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) =>
        finish(prompts.map((prompt) => (prompt.echo ? "" : auth.password))));
    }
    try {
      client.connect({
        host: target.host,
        port: target.port,
        username: target.user,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 10_000,
        // The post-quantum exchange depends on what the crypto library exports; the rest is universal.
        algorithms: { kex: { append: [], prepend: [], remove: "mlkem768x25519-sha256" as KexAlgorithm } },
        hostVerifier: (key: Buffer) => {
          const accepted = verify(fingerprintOf(key));
          refused = !accepted;
          return accepted;
        },
        ...("password" in auth
          ? { password: auth.password, tryKeyboard: true }
          : { privateKey: auth.privateKey, passphrase: auth.passphrase || undefined }),
      });
    } catch (error) {
      settle(connectionError(error as Error));
    }
  });
}

function tail(): { add(chunk: Buffer): void; text(): string } {
  let kept: Buffer = Buffer.alloc(0);
  return {
    add(chunk) {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > OUTPUT_LIMIT) kept = kept.subarray(kept.length - OUTPUT_LIMIT);
    },
    text: () => kept.toString("utf8"),
  };
}

function run(client: SshClient, command: string, { timeoutMs = COMMAND_TIMEOUT_MS, signal }: ExecOptions): Promise<ExecResult> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stdout = tail();
    const stderr = tail();
    let code: number | null | undefined;
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      client.off("close", onClose);
      settle();
    };
    const fail = (error: unknown): void => finish(() => reject(error));
    const onAbort = (): void => fail(signal?.reason);
    const onClose = (): void => fail(connectionLost());
    const timer = setTimeout(() => fail(new SshError("timeout", {
      title: "The server took too long to answer",
      hint: "It may be busy. Wait a minute, then try again.",
    })), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    client.once("close", onClose);

    const attach = (error: Error | undefined, channel: ClientChannel): void => {
      if (error) return fail(connectionLost(error.message));
      channel.on("data", stdout.add);
      channel.stderr.on("data", stderr.add);
      channel.on("exit", (status: number | null) => { code = status; });
      channel.on("close", () => {
        // No exit status at all: the connection dropped while the command ran.
        if (code === undefined) return fail(connectionLost());
        const result = { code: code ?? 255, stdout: stdout.text(), stderr: stderr.text() };
        finish(() => resolve(result));
      });
    };
    try {
      client.exec(command, attach);
    } catch (error) {
      fail(connectionLost((error as Error).message));
    }
  });
}

/** Signs in, lets `use` run any number of commands, and always disconnects. */
export async function withConnection<T>(target: SshTarget, use: (exec: Exec) => Promise<T>, signal?: AbortSignal): Promise<T> {
  let seen = "";
  const client = await open(target, (fingerprint) => {
    seen = fingerprint;
    return target.hostKey === null || target.hostKey === fingerprint;
  }, signal);
  try {
    if (target.hostKey === null) target.onHostKey?.(seen);
    return await use((command, options = {}) => run(client, command, { signal, ...options }));
  } finally {
    client.end();
    client.destroy();
  }
}

/** Reads the host key and hangs up before the sign-in starts: no user name or password is sent. */
export async function readHostKey(host: string, port: number): Promise<string> {
  let seen = "";
  try {
    const client = await open({ host, port, user: "unused", auth: { password: "" }, hostKey: null }, (fingerprint) => {
      seen = fingerprint;
      return false;
    });
    client.destroy();
  } catch (error) {
    if (!seen) throw error;
  }
  return seen;
}

export function createSsh(): Ssh {
  return {
    exec: (target, command, options = {}) =>
      withConnection(target, (exec) => exec(command, options), options.signal),
  };
}
