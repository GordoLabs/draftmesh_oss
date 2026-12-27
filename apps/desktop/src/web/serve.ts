// Puts a Deployer server together: accounts, sign-in, the manager, and the door in front of them.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { openMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { startSessionSweep } from "@draftmesh/daemon/oss/session-sweep";
import type { Host } from "../main/build-manager";
import type { Manager } from "../main/manager";
import { createActivityLog } from "./activity";
import { createBox, readKey } from "./box";
import type { WebConfig } from "./config";
import { createFront, type Front } from "./front";
import { createPeople, PRODUCT } from "./people";
import { createProvider } from "./provider";
import { createUploads } from "./uploads";

/** How long a stop waits for work to end. */
const SHUTDOWN_MS = 30_000;
/** The same while a server is being changed: Terraform finishes the resource it is on and writes it down. */
const SHUTDOWN_CRITICAL_MS = 15 * 60_000;

export type ManagerParts = Pick<Host, "edition" | "data" | "box" | "source" | "awsProfiles" | "picker" | "openExternal" | "copyText" | "revealFolder" | "onChange" | "onRemoved">;

export interface ServeOptions {
  buildManager(parts: ManagerParts): Manager;
  /** The bundled pages. */
  assetsDir: string;
  log(line: string): void;
  now?(): number;
}

export interface Running {
  origin: string;
  close(): Promise<void>;
}

export async function serve(config: WebConfig, { buildManager, assetsDir, log, now = Date.now }: ServeOptions): Promise<Running> {
  mkdirSync(config.data, { recursive: true, mode: 0o700 });
  const box = createBox(readKey(config.keyFile ?? join(config.data, "secret.key"), config.keyFile === null));
  const meta = await openMetaStore("sqlite:meta.db", { baseDir: config.data });
  let origin = config.publicOrigin;
  const publicOrigin = (): string => origin ?? "http://127.0.0.1";
  let front: Front | null = null;

  const people = createPeople({ meta, auth: config.auth.kind, publicOrigin, onRevoked: (memberId) => front?.drop({ memberId }), now });
  const signIn = await createProvider(config.auth, {
    meta, publicOrigin, log, now, product: PRODUCT,
    installId: await meta.install.id(),
    onSessionRevoked: (sessionId) => front?.drop({ sessionId }),
  }, config.trustedProxy, people.revoke);

  const opened = new AsyncLocalStorage<{ url: string | null }>();
  const uploads = createUploads(now);
  const manager = buildManager({
    edition: "server",
    data: config.data,
    box,
    source: config.source,
    picker: uploads.picker,
    // A profile would be one of the server's own.
    awsProfiles: async () => [],
    openExternal: async (url) => {
      const request = opened.getStore();
      if (request) request.url = url;
    },
    // The browser sees to these.
    copyText: () => undefined,
    revealFolder: async () => undefined,
    onChange: (view) => front?.changed(view),
    onRemoved: (id) => front?.removed(id),
  });

  front = createFront({
    calls: manager, provider: signIn.provider, people, uploads, assetsDir, publicOrigin, log, now,
    allowedNetworks: config.allowedNetworks,
    trustedProxy: config.trustedProxy,
    activity: createActivityLog(join(config.data, "activity.log"), log, () => new Date(now())),
    async opening(work) {
      const request = { url: null as string | null };
      return { value: await opened.run(request, work), url: request.url };
    },
  });
  // The names the activity log needs, before anyone asks for the list.
  for (const view of await manager.list()) front.changed(view);

  const { handle } = front;
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.bind, resolve);
  });
  origin ??= `http://${config.bind.includes(":") ? `[${config.bind}]` : config.bind}:${(server.address() as AddressInfo).port}`;

  const sweep = startSessionSweep(meta, { log, now });
  // Prints the setup link while there is no owner. A Deployer that set this server up looks for these lines.
  await signIn.provider.start();
  signIn.follow();
  log(`DraftMesh is running at ${origin}`);

  let closing: Promise<void> | null = null;
  return {
    origin,
    close: () => closing ??= (async () => {
      server.close();
      const critical = manager.critical();
      if (critical) log("A server is still being changed. Stopping once the current step is done, which can take a few minutes.");
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, critical ? SHUTDOWN_CRITICAL_MS : SHUTDOWN_MS); });
      await Promise.race([manager.shutdown().catch(() => undefined), timeout]);
      clearTimeout(timer);
      front?.close();
      server.closeAllConnections();
      sweep.stop();
      await signIn.close();
      await meta.close();
    })(),
  };
}
