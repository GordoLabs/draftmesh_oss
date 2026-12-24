import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import type { Server } from "ssh2";
import type { KeyPair } from "../../src/shared/internal";
import { fingerprintOf } from "../../src/ssh/client";

type Reply = { code?: number; stdout?: string; stderr?: string; drop?: boolean } | "hang";

export interface FakeServer {
  port: number;
  fingerprint: string;
  /** Every sign-in attempt, as "method" or "method:secret". */
  attempts: string[];
  commands: string[];
  /** Public key lines that may sign in. */
  authorized: Set<string>;
  connections: number;
  close(): Promise<void>;
}

export function newKey(passphrase?: string): KeyPair {
  const { private: privateKey, public: publicKey } = ssh2.utils.generateKeyPairSync("ed25519", {
    comment: "draftmesh-deployer",
    ...(passphrase ? { passphrase, cipher: "aes256-ctr", rounds: 4 } : {}),
  } as Parameters<typeof ssh2.utils.generateKeyPairSync>[1]);
  return { privateKey, publicKey, privateKeyPath: "/unused" };
}

const blob = (line: string): string => line.split(" ")[1]!;

export async function startServer(options: {
  password?: string;
  /** Offer the password only through keyboard-interactive, as PAM setups do. */
  interactive?: boolean;
  exec?: (command: string) => Reply | Promise<Reply>;
} = {}): Promise<FakeServer> {
  const host = newKey();
  const parsed = ssh2.utils.parseKey(host.publicKey);
  if (parsed instanceof Error) throw parsed;
  const fake: Omit<FakeServer, "port" | "close"> = {
    fingerprint: fingerprintOf(parsed.getPublicSSH()),
    attempts: [],
    commands: [],
    authorized: new Set(),
    connections: 0,
  };
  const server: Server = new ssh2.Server({ hostKeys: [host.privateKey] }, (client) => {
    fake.connections++;
    client.on("error", () => undefined);
    client.on("authentication", (ctx) => {
      const methods = [options.interactive ? "keyboard-interactive" : "password", "publickey"] as const;
      if (ctx.method === "password") {
        fake.attempts.push(`password:${ctx.password}`);
        if (!options.interactive && ctx.password === options.password) return ctx.accept();
      } else if (ctx.method === "keyboard-interactive" && options.interactive) {
        ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
          fake.attempts.push(`interactive:${answers[0]}`);
          if (answers[0] === options.password) ctx.accept();
          else ctx.reject([...methods]);
        });
        return;
      } else if (ctx.method === "publickey") {
        const known = [...fake.authorized].find((line) => blob(line) === ctx.key.data.toString("base64"));
        const key = known && ssh2.utils.parseKey(known);
        if (key && !(key instanceof Error)) {
          if (!ctx.signature) return ctx.accept();
          if (key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) {
            fake.attempts.push("publickey");
            return ctx.accept();
          }
        }
      } else fake.attempts.push(ctx.method);
      ctx.reject([...methods]);
    });
    client.on("session", (accept) => {
      accept().on("exec", (acceptExec, _reject, { command }) => {
        const channel = acceptExec();
        fake.commands.push(command);
        void Promise.resolve(options.exec?.(command) ?? {}).then((reply) => {
          if (reply === "hang") return;
          if (reply.stdout) channel.write(reply.stdout);
          if (reply.stderr) channel.stderr.write(reply.stderr);
          if (reply.drop) return void client.end();
          channel.exit(reply.code ?? 0);
          channel.end();
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(fake, {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}
