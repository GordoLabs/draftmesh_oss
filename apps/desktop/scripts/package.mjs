// Builds the installers for this computer's platform into release/. `--dir` stops at the unpacked
// app. Never publishes.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { bundle } from "../build.mjs";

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
  args.push("--config.mac.identity=-");
}
const cli = createRequire(import.meta.url).resolve("electron-builder/cli.js");
const result = spawnSync(process.execPath, [cli, ...args], { cwd: appDir, env, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
