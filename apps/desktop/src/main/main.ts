// The Electron shell: one window, our own pages only, and the manager behind a checked IPC table.
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, protocol, safeStorage, session, shell } from "electron";
import { mkdirSync } from "node:fs";
import { resolve4, resolveNs } from "node:dns/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createDnsProviders } from "../dns";
import { fetchCloudflareRanges } from "../dns/cloudflare-ranges";
import { detectDns } from "../dns/detect";
import { createStore } from "../engine/store";
import { createTerraform } from "../engine/terraform";
import type { AppInfo } from "../shared/contract";
import type { SecretBox } from "../shared/internal";
import { RELEASE_COMMIT } from "../shared/release";
import { createSsh } from "../ssh/client";
import { createFinisher } from "../ssh/finisher";
import { createOnboarding } from "../ssh/onboarding";
import { createTargets, extraEnv, listAwsProfiles, validateSettings } from "../targets";
import { serveAsset } from "./assets";
import { CALL_NAMES, CHANGED, REMOVED, channelOf, dispatch, isTrustedSender } from "./ipc";
import { createManager, type Manager } from "./manager";
import { createWorkosSetup } from "../signin/workos";
import { APP_ORIGIN, APP_SCHEME } from "./origin";
import { createPicker } from "./picker";

const NAME = "DraftMesh Deployer";
/** How long quitting waits for work to stop. */
const SHUTDOWN_MS = 30_000;
/**
 * The same while a server is being changed: Terraform first finishes the resource it is on, then
 * writes it down. Leaving earlier would lose track of something that costs money.
 */
const SHUTDOWN_CRITICAL_MS = 15 * 60_000;

app.setName(NAME);
// Before the lock and before anything reads the folder: tests run beside a real installation.
const userData = process.env.DRAFTMESH_DEPLOYER_USER_DATA;
if (userData && isAbsolute(userData)) {
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  app.setPath("userData", userData);
}

let window: BrowserWindow | null = null;
let manager: Manager | null = null;
/** The user chose to stop a running deployment. */
let quitAnyway = false;
let stopping = false;
let stopped = false;

function send(channel: string, value: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, value);
}

function showWindow(): void {
  if (!window) return void (app.isReady() && manager && openWindow());
  if (window.isMinimized()) window.restore();
  window.focus();
}

/** False when something is being changed and the user would rather wait. */
function mayQuit(): boolean {
  if (quitAnyway || !manager?.critical()) return true;
  const options: Electron.MessageBoxSyncOptions = {
    type: "warning",
    message: "Your server is still being changed.",
    detail: "Quitting now can leave it half finished, and what was created so far keeps costing money until you finish or remove it. The app closes once the current step has stopped safely, which can take a few minutes.",
    buttons: ["Keep working", "Quit anyway"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  quitAnyway = (window ? dialog.showMessageBoxSync(window, options) : dialog.showMessageBoxSync(options)) === 1;
  return quitAnyway;
}

function openWindow(): void {
  window = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 820,
    minHeight: 600,
    title: NAME,
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
      spellcheck: false,
    },
  });
  const { webContents } = window;
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => event.preventDefault());
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.once("ready-to-show", () => window?.show());
  window.on("close", (event) => {
    if (!mayQuit()) event.preventDefault();
  });
  window.on("closed", () => (window = null));
  void window.loadURL(`${APP_ORIGIN}/`);
}

function buildMenu(): Menu {
  const mac = process.platform === "darwin";
  return Menu.buildFromTemplate([
    ...(mac ? [{ role: "appMenu" as const }] : [{ label: "File", submenu: [{ role: "quit" as const }] }]),
    { role: "editMenu" }, // Copy and paste shortcuts do not work on macOS without it.
    ...(app.isPackaged ? [] : [{ role: "viewMenu" as const }]),
    { role: "windowMenu" },
  ]);
}

const secretBox: SecretBox = {
  // On Linux without a keyring, "encrypted" means a password anyone can read in Electron's source.
  available: () => safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())),
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (sealed) => safeStorage.decryptString(sealed),
};

async function chooseFile(purpose: "gcp-key" | "ssh-key"): Promise<string | null> {
  const options: Electron.OpenDialogOptions = purpose === "gcp-key"
    ? { title: "Choose the service account key", properties: ["openFile"], filters: [{ name: "Key file", extensions: ["json"] }] }
    : { title: "Choose your private key", properties: ["openFile", "showHiddenFiles"], defaultPath: join(homedir(), ".ssh") };
  const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
  return picked.canceled ? null : picked.filePaths[0] ?? null;
}

function buildManager(): Manager {
  const resources = app.isPackaged ? process.resourcesPath : null;
  const data = app.getPath("userData");
  const ssh = createSsh();
  return createManager({
    store: createStore({
      root: join(data, "deployments"),
      templatesDir: resources ? join(resources, "terraform") : join(__dirname, "../../../deploy/terraform"),
      locksDir: resources ? join(resources, "locks") : join(__dirname, "../locks"),
      box: secretBox,
    }),
    terraform: createTerraform({ toolsDir: join(data, "tools"), fetchFn: (input, init) => net.fetch(input as string, init) }),
    targets: createTargets(),
    dns: createDnsProviders(),
    workos: createWorkosSetup(),
    detectDns: (domain) => detectDns(resolveNs, domain),
    onboarding: createOnboarding(),
    finisher: createFinisher({ ssh }),
    validateSettings,
    extraEnv,
    awsProfiles: listAwsProfiles,
    picker: createPicker(chooseFile),
    resolve4,
    cloudflareRanges: () => fetchCloudflareRanges(),
    version: app.getVersion(),
    platform: process.platform as AppInfo["platform"],
    releaseCommit: RELEASE_COMMIT,
    canRemember: secretBox.available,
    openExternal: (url) => shell.openExternal(url),
    copyText: (text) => clipboard.writeText(text),
    revealFolder: async (path) => void (await shell.openPath(path)),
    now: () => new Date(),
    onChange: (view) => send(CHANGED, view),
    onRemoved: (id) => send(REMOVED, id),
  });
}

async function run(): Promise<void> {
  await app.whenReady();
  Menu.setApplicationMenu(buildMenu());
  protocol.handle(APP_SCHEME, (request) => serveAsset(join(__dirname, "renderer"), request));
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  const running = (manager = buildManager());
  for (const name of CALL_NAMES) {
    ipcMain.handle(channelOf(name), (event, ...args: unknown[]) => {
      if (!isTrustedSender(event)) throw new Error("Refused");
      return dispatch(running, name, args);
    });
  }
  openWindow();
}

if (app.requestSingleInstanceLock()) {
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }]);
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  // A wizard has nothing to do without its window, on macOS too.
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (stopped || !manager) return;
    event.preventDefault();
    if (stopping || !mayQuit()) return;
    stopping = true;
    const timeout = new Promise((done) => setTimeout(done, manager?.critical() ? SHUTDOWN_CRITICAL_MS : SHUTDOWN_MS));
    void Promise.race([manager.shutdown().catch(() => undefined), timeout]).then(() => {
      stopped = true;
      app.quit();
    });
  });
  run().catch((error: unknown) => {
    dialog.showErrorBox(`${NAME} could not start`, error instanceof Error ? error.message : "Please restart your computer and try again.");
    app.exit(1);
  });
} else {
  app.quit();
}
