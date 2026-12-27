// Starts the real app with an empty data folder and waits until its first page works: that takes the
// bundle, the preload script inside Electron's sandbox, the main process and the window together,
// which no unit test loads. package.mjs runs it on what it built. By hand:
//   node apps/desktop/scripts/check.mjs [the app's executable]   (without one: dist/ in the development Electron)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const READY = "Put DraftMesh on a server of your own";
const TIMEOUT_MS = 60_000;

/** The text of the app's page, over the debugging port of this one run. */
async function pageText(port) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = pages.find((p) => p.type === "page");
  if (!page) return "";
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.body?.innerText ?? ''" } }));
      socket.onmessage = ({ data }) => resolve(JSON.parse(data).result?.result?.value ?? "");
      socket.onerror = () => reject(new Error("The page did not answer."));
      socket.onclose = () => reject(new Error("The page went away."));
    });
  } finally {
    socket.close();
  }
}

/** Leaves a real installation alone: its own data folder, and no question about the keychain on a Mac. */
export async function checkApp(command, args = []) {
  const data = mkdtempSync(join(tmpdir(), "draftmesh-deployer-check-"));
  const env = { ...process.env, DRAFTMESH_DEPLOYER_USER_DATA: data };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(command, [...args, "--remote-debugging-port=0", "--use-mock-keychain"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let output = "";
  let failed = null;
  child.stderr.on("data", (chunk) => (output += chunk));
  child.on("error", (error) => (failed = error));
  const exited = new Promise((resolve) => child.on("close", resolve));
  let text = "";
  try {
    for (const end = Date.now() + TIMEOUT_MS; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 250))) {
      if (failed || child.exitCode !== null || child.signalCode !== null) break;
      const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output)?.[1];
      if (port) text = await pageText(port).catch(() => text);
      if (text.includes(READY)) return;
    }
    throw new Error(`The app did not get to its first page. It shows: ${JSON.stringify(text)}\n${failed ?? output}`);
  } finally {
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    if (!failed) await exited;
    clearTimeout(timer);
    rmSync(data, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const given = process.argv[2];
  if (given) {
    await checkApp(given);
  } else {
    const electron = join(createRequire(import.meta.url).resolve("electron/package.json"), "..");
    const binary = join(electron, "dist", readFileSync(join(electron, "path.txt"), "utf8").trim());
    await checkApp(binary, [fileURLToPath(new URL("..", import.meta.url))]);
  }
  console.log("The app starts and shows its first page.");
}
