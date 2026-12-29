// Builds the installers for this computer's platform into release/. `--dir` stops at the unpacked
// app. Starts what it built, and fails when that does not work. Never publishes.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "../build.mjs";
import { checkApp } from "./check.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const unknown = process.argv.slice(2).filter((a) => a !== "--dir" && a !== "--");
if (unknown.length > 0) throw new Error(`Unknown option ${unknown[0]}. The only option is --dir.`);

const { commit } = await bundle();
console.log(`New servers build commit ${commit}`);

const platform = { darwin: "--mac", win32: "--win", linux: "--linux" }[process.platform];
if (!platform) throw new Error(`No installer is configured for ${process.platform}.`);
const args = [platform, "--publish", "never"];
if (process.argv.includes("--dir")) args.push("--dir");

const env = { ...process.env };
if (process.platform === "darwin" && !env.CSC_LINK && !env.CSC_NAME) {
  // Do not search the keychain for a personal certificate. The ad-hoc signature ("-") names nobody,
  // but Apple silicon refuses to start an app without one.
  env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  // The hardened runtime refuses to load Electron's frameworks under an ad-hoc signature.
  args.push("--config.mac.identity=-", "--config.mac.hardenedRuntime=false");
}
// A Mac tags files in synced folders (Documents, Desktop) with Finder attributes, and codesign
// refuses those, so build outside them and copy the result back.
const release = join(appDir, "release");
const staging = process.platform === "darwin" ? mkdtempSync(join(tmpdir(), "draftmesh-deployer-")) : null;
if (staging) args.push(`--config.directories.output=${staging}`);
const cli = createRequire(import.meta.url).resolve("electron-builder/cli.js");
const result = spawnSync(process.execPath, [cli, ...args], { cwd: appDir, env, stdio: "inherit" });
if (result.status === 0) {
  try {
    await checkBuilt(staging ?? release);
  } catch (error) {
    if (staging) rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
if (staging) {
  if (result.status === 0) {
    rmSync(release, { recursive: true, force: true });
    cpSync(staging, release, { recursive: true, verbatimSymlinks: true });
  }
  rmSync(staging, { recursive: true, force: true });
}
if (result.error) throw result.error;
process.exit(result.status ?? 1);

/** Starts the unpacked app for this computer's processor. */
async function checkBuilt(folder) {
  const built = {
    darwin: [`mac-${process.arch}`, "mac"].map((name) => join(folder, name, "GordoLabs Deployer.app/Contents/MacOS/GordoLabs Deployer")),
    win32: [join(folder, "win-unpacked/GordoLabs Deployer.exe")],
    linux: [join(folder, "linux-unpacked/draftmesh-deployer")],
  }[process.platform].find((file) => existsSync(file));
  if (!built) throw new Error(`Found no app to check in ${folder}.`);
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return console.warn("NOT CHECKED whether the app starts: there is no display. Run this under xvfb-run.");
  }
  await checkApp(built);
  console.log("The packaged app starts and shows its first page.");
}
