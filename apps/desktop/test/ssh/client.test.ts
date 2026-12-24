import { afterEach, expect, test } from "vitest";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { checkPrivateKey, createSsh, readHostKey, SshError } from "../../src/ssh/client";
import type { SshTarget } from "../../src/shared/internal";
import { newKey, startServer, type FakeServer } from "./fake-server";

const PASSWORD = "correct horse";
let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const target = (over: Partial<SshTarget> = {}): SshTarget =>
  ({ host: "127.0.0.1", port: server!.port, user: "root", auth: { password: PASSWORD }, hostKey: null, ...over });
const failure = async (promise: Promise<unknown>): Promise<SshError> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(SshError);
  return error as SshError;
};

test("reports the host key, runs the command and returns both streams and the exit code", async () => {
  server = await startServer({ password: PASSWORD, exec: () => ({ code: 3, stdout: "out", stderr: "err" }) });
  const seen: string[] = [];
  const result = await createSsh().exec(target({ onHostKey: (f) => seen.push(f) }), "whoami");
  expect(result).toEqual({ code: 3, stdout: "out", stderr: "err" });
  expect(server.commands).toEqual(["whoami"]);
  expect(seen).toEqual([server.fingerprint]);
  expect(server.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
});

test("reading the host key hangs up before any sign-in", async () => {
  server = await startServer({ password: PASSWORD });
  expect(await readHostKey("127.0.0.1", server.port)).toBe(server.fingerprint);
  expect(server.attempts).toEqual([]);
});

test("refuses a changed host key before any sign-in", async () => {
  server = await startServer({ password: PASSWORD });
  const seen: string[] = [];
  const error = await failure(createSsh().exec(target({ hostKey: `SHA256:${"A".repeat(43)}`, onHostKey: (f) => seen.push(f) }), "x"));
  expect(error.kind).toBe("hostKey");
  expect(error.user.title).toContain("identity has changed");
  expect(server.attempts).toEqual([]);
  expect(seen).toEqual([]);
});

test("a wrong password is an auth error, and does not report the host key as trusted", async () => {
  server = await startServer({ password: "something else" });
  const seen: string[] = [];
  const error = await failure(createSsh().exec(target({ onHostKey: (f) => seen.push(f) }), "x"));
  expect(error.kind).toBe("auth");
  expect(JSON.stringify(error.user)).not.toContain(PASSWORD);
  expect(seen).toEqual([]);
});

test("signs in with a password the server asks for interactively", async () => {
  server = await startServer({ password: PASSWORD, interactive: true });
  expect((await createSsh().exec(target(), "x")).code).toBe(0);
  expect(server.attempts).toContain(`interactive:${PASSWORD}`);
});

test("signs in with a key, also one with a passphrase", async () => {
  server = await startServer();
  const key = newKey("open sesame");
  server.authorized.add(key.publicKey);
  const auth = { privateKey: key.privateKey, passphrase: "open sesame" };
  expect((await createSsh().exec(target({ auth, hostKey: server.fingerprint }), "x")).code).toBe(0);
});

test("explains a missing passphrase, a wrong one, a public key and a file that is no key", () => {
  const key = newKey("open sesame");
  const title = (privateKey: string, passphrase?: string): string => {
    try {
      checkPrivateKey(privateKey, passphrase);
      return "";
    } catch (error) {
      return (error as SshError).user.title;
    }
  };
  expect(title(key.privateKey, "open sesame")).toBe("");
  expect(title(key.privateKey)).toContain("protected by a passphrase");
  expect(title(key.privateKey, "")).toContain("protected by a passphrase");
  expect(title(key.privateKey, "wrong")).toContain("passphrase does not open");
  expect(title(key.publicKey)).toContain("public key");
  expect(title("hello")).toContain("not a private key");
});

test("nobody listening, and a listener that is not SSH, cannot be reached", async () => {
  const plain = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
  const { port } = plain.address() as AddressInfo;
  const at = { host: "127.0.0.1", port, user: "root", auth: { password: PASSWORD }, hostKey: null };
  expect((await failure(createSsh().exec(at, "x"))).kind).toBe("unreachable");
  await new Promise((resolve) => plain.close(resolve));
  expect((await failure(createSsh().exec(at, "x"))).kind).toBe("unreachable");
});

test("a dropped connection is an error, never an exit code", async () => {
  server = await startServer({ password: PASSWORD, exec: () => ({ stdout: "partial", drop: true }) });
  const error = await failure(createSsh().exec(target(), "x"));
  expect(error.user.title).toContain("connection to the server was lost");
});

test("a command that hangs times out, and an abort stops it", async () => {
  server = await startServer({ password: PASSWORD, exec: () => "hang" });
  expect((await failure(createSsh().exec(target(), "x", { timeoutMs: 100 }))).kind).toBe("timeout");
  const abort = new AbortController();
  const running = createSsh().exec(target(), "x", { signal: abort.signal });
  setTimeout(() => abort.abort(), 100);
  await expect(running).rejects.toMatchObject({ name: "AbortError" });
});

test("keeps the end of a long output", async () => {
  server = await startServer({ password: PASSWORD, exec: () => ({ stdout: `${"x".repeat(1_000_000)}the end` }) });
  const { stdout } = await createSsh().exec(target(), "x");
  expect(stdout.length).toBeLessThanOrEqual(256 * 1024);
  expect(stdout.endsWith("the end")).toBe(true);
});
