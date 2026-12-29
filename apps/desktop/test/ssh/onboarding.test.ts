import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DRAFTMESH } from "../../src/products";
import { createOnboarding } from "../../src/ssh/onboarding";
import type { Credentials } from "../../src/shared/contract";
import { DeployError } from "../../src/shared/internal";
import { newKey, startServer, type FakeServer } from "./fake-server";

const PASSWORD = "it's a $(secret)";
const appKey = newKey();
const facts = {
  os: "Linux", arch: "x86_64", uid: "0", systemd: "yes", memory: "MemTotal: 3900000 kB SwapTotal: 0 kB",
} as Record<string, string | undefined>;

let home: string;
let server: FakeServer | undefined;
let probe: typeof facts;
let acceptAppKey: boolean;

/** The probe is answered from `probe`; everything else really runs under sh, in a temp home. */
async function boot(options: { interactive?: boolean } = {}): Promise<FakeServer> {
  server = await startServer({
    password: PASSWORD,
    ...options,
    exec: async (command) => {
      if (command.includes("dm:os")) {
        return { stdout: `Welcome!\r\n${Object.entries(probe).filter(([, v]) => v !== undefined).map(([k, v]) => `dm:${k}=${v}\n`).join("")}` };
      }
      const code = await new Promise<number>((resolve) =>
        execFile("/bin/sh", ["-c", command], { env: { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8" } }, (error) => resolve(error ? 1 : 0)));
      if (acceptAppKey) {
        for (const line of (await readFile(join(home, ".ssh/authorized_keys"), "utf8")).split("\n")) {
          if (line === appKey.publicKey) server!.authorized.add(line);
        }
      }
      return { code };
    },
  });
  return server;
}

const credentials = (over: Partial<Extract<Credentials, { target: "server" }>> = {}): Extract<Credentials, { target: "server" }> => ({
  target: "server", host: "127.0.0.1", port: server!.port, user: "root",
  auth: { kind: "password", password: PASSWORD }, acceptedFingerprint: server!.fingerprint, ...over,
});
const failure = async (promise: Promise<unknown>): Promise<DeployError["user"]> => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(DeployError);
  return (error as DeployError).user;
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dm-ssh-"));
  probe = { ...facts };
  acceptAppKey = true;
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(home, { recursive: true, force: true });
});

test("the first try returns the fingerprint and never signs in", async () => {
  await boot();
  const outcome = await createOnboarding().connect({ credentials: credentials({ acceptedFingerprint: undefined }), appKey, product: DRAFTMESH });
  expect(outcome).toEqual({ kind: "confirmHostKey", fingerprint: server!.fingerprint });
  expect(server!.attempts).toEqual([]);
});

test("another host key than the confirmed one gets no password", async () => {
  await boot();
  const user = await failure(createOnboarding().connect({ credentials: credentials({ acceptedFingerprint: `SHA256:${"B".repeat(43)}` }), appKey, product: DRAFTMESH }));
  expect(user.title).toContain("identity has changed");
  expect(server!.attempts).toEqual([]);
});

test.each([false, true])("installs the key once and signs in with it (interactive: %s)", async (interactive) => {
  await boot({ interactive });
  for (let round = 0; round < 2; round++) {
    const outcome = await createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH });
    expect(outcome).toEqual({ kind: "connected", accountLabel: "root@127.0.0.1", hostKey: server!.fingerprint });
    expect(server!.attempts.at(-1)).toBe("publickey");
  }
  const file = join(home, ".ssh/authorized_keys");
  expect(await readFile(file, "utf8")).toBe(`${appKey.publicKey}\n`);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(join(home, ".ssh"))).mode & 0o777).toBe(0o700);
});

test("keeps the keys that are there, also without a newline at the end", async () => {
  await mkdir(join(home, ".ssh"));
  const file = join(home, ".ssh/authorized_keys");
  await writeFile(file, "ssh-ed25519 AAAA someone");
  await chmod(file, 0o664);
  await boot();
  await createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH });
  expect(await readFile(file, "utf8")).toBe(`ssh-ed25519 AAAA someone\n${appKey.publicKey}\n`);
  expect((await stat(file)).mode & 0o022).toBe(0);
});

test("signs in with the user's own key file", async () => {
  await boot();
  const own = newKey("pass phrase");
  server!.authorized.add(own.publicKey);
  const connect = (passphrase?: string) => createOnboarding().connect({
    credentials: credentials({ auth: { kind: "keyFile", keyFileRef: "ref", passphrase } }), privateKey: own.privateKey, appKey, product: DRAFTMESH,
  });
  expect((await failure(connect())).title).toContain("passphrase");
  expect(server!.connections).toBe(0);
  expect((await connect("pass phrase")).kind).toBe("connected");
});

test("a wrong password, and a server that refuses keys, are told apart", async () => {
  await boot();
  const wrong = credentials({ auth: { kind: "password", password: "nope" } });
  expect((await failure(createOnboarding().connect({ credentials: wrong, appKey, product: DRAFTMESH }))).title).toContain("did not accept the user name");
  acceptAppKey = false;
  expect((await failure(createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH }))).title).toContain("does not accept sign-in with a key");
});

test.each([
  ["not Linux", { os: "FreeBSD" }, "FreeBSD"],
  ["no answer", { os: undefined }, "could not be checked"],
  ["no systemd", { systemd: undefined }, "systemd"],
  ["a 32-bit processor", { arch: "i686" }, "processor"],
  ["no administrator rights", { uid: "1000" }, "cannot manage the server"],
  ["too little memory", { memory: "MemTotal: 2000000 kB SwapTotal: 500000 kB" }, "2.5 GB"],
  ["port 80 taken", { listen0050: "yes" }, "port 80"],
  ["both ports taken", { listen0050: "yes", listen01BB: "yes" }, "port 80 and port 443"],
])("refuses a server with %s, before it changes anything", async (_name, change, title) => {
  await boot();
  Object.assign(probe, change);
  expect((await failure(createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH }))).title).toContain(title);
  expect(server!.commands).toHaveLength(1);
});

test.each([
  ["an expired password", { code: 1, stderr: "WARNING: Your password has expired.\nPassword change required but no TTY available.\n" }, "wants a new password"],
  ["root turned away", { code: 142, stdout: 'Please login as the user "ubuntu" rather than the user "root".\n' }, "does not let root sign in"],
])("explains %s", async (_name, reply, title) => {
  server = await startServer({ password: PASSWORD, exec: () => reply });
  const user = await failure(createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH }));
  expect(user.title).toContain(title);
  if ("stdout" in reply) expect(user.hint).toContain('"ubuntu"');
});

test.each([
  ["sudo without a password", { uid: "1000", sudo: "yes" }],
  ["memory with swap", { memory: "MemTotal: 2000000 kB SwapTotal: 2000000 kB" }],
  ["an ARM processor", { arch: "aarch64" }],
  ["DraftMesh on the ports already", { listen0050: "yes", listen01BB: "yes", installed: "yes" }],
])("accepts %s", async (_name, change) => {
  await boot();
  Object.assign(probe, change);
  expect((await createOnboarding().connect({ credentials: credentials(), appKey, product: DRAFTMESH })).kind).toBe("connected");
});

test("stopServer stops the containers, keeps the volumes, and reports a failure", async () => {
  let code = 0;
  server = await startServer({ password: PASSWORD, exec: () => ({ code, stderr: "boom" }) });
  const target = { host: "127.0.0.1", port: server.port, user: "root", auth: { password: PASSWORD }, hostKey: server.fingerprint };
  const seen: number[] = [];
  const beforeChange = async (): Promise<void> => void seen.push(server!.commands.length);
  await createOnboarding().stopServer(target, DRAFTMESH, appKey.publicKey, beforeChange);
  expect(seen).toEqual([0]);
  expect(server.commands[0]).toContain("docker compose --project-directory /opt/draftmesh down");
  expect(server.commands[0]).not.toMatch(/down\s+(-v|--volumes)/);
  expect(server.commands).toHaveLength(2);
  code = 1;
  expect((await failure(createOnboarding().stopServer(target, DRAFTMESH, appKey.publicKey, beforeChange))).detail).toBe("boom");
  expect(seen).toHaveLength(2);

  // The key stays for the next try.
  expect(server.commands).toHaveLength(3);

  // Signing in failed, so nothing was about to change.
  await failure(createOnboarding().stopServer({ ...target, auth: { password: "nope" } }, DRAFTMESH, appKey.publicKey, beforeChange));
  expect(seen).toHaveLength(2);
});

test("a delete takes only the app's own key off the server", async () => {
  await boot();
  const dir = join(home, ".ssh");
  const file = join(dir, "authorized_keys");
  await mkdir(dir, { mode: 0o700 });
  const others = `# mine\n${newKey().publicKey}\nfrom="10.0.0.1" ${appKey.publicKey}\n`;
  const target = { host: "127.0.0.1", port: server!.port, user: "root", auth: { password: PASSWORD }, hostKey: server!.fingerprint };
  const app = `${appKey.publicKey}\n`;
  // In a UTF-8 locale grep takes a Latin-1 line for binary data and leaves it out.
  const odd = `${newKey().publicKey}-Jos\xe9\n`;
  const nul = `# \0\n${app}`;
  const cases = [
    [others + app, others], [app + others + app, others], [app, ""], [others, others], [appKey.publicKey, ""],
    [app + others.trimEnd(), others], [others + appKey.publicKey, others], [odd + app + others, odd + others], [nul, nul],
  ] as const;
  for (const [before, after] of cases) {
    await writeFile(file, before, "latin1");
    await chmod(file, 0o640);
    await createOnboarding().stopServer(target, DRAFTMESH, appKey.publicKey, async () => undefined);
    expect(await readFile(file, "latin1")).toBe(after);
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await readdir(dir)).toEqual(["authorized_keys"]);
  }
});
