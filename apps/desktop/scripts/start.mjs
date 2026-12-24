// Runs the app from source: fetches the Electron binary when it is missing, bundles, starts.
// Electron is not an approved pnpm build, so `pnpm install` leaves the binary out on purpose.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "../build.mjs";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const electronDir = path.dirname(createRequire(import.meta.url).resolve("electron/package.json"));

function electronBinary() {
  const pathFile = path.join(electronDir, "path.txt");
  if (!existsSync(pathFile)) return null;
  const binary = path.join(electronDir, "dist", readFileSync(pathFile, "utf8").trim());
  return existsSync(binary) ? binary : null;
}

if (!electronBinary()) {
  console.log("Downloading Electron (first run only)...");
  execFileSync(process.execPath, [path.join(electronDir, "install.js")], { stdio: "inherit" });
}
const binary = electronBinary();
if (!binary) throw new Error("The Electron binary is still missing after its installer ran.");

await bundle();
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // Editors' terminals set it; the app would start as plain Node.
// The folder, not dist/main.cjs: Electron then reads the app's name (and data folder) from package.json.
const child = spawn(binary, [appDir, ...process.argv.slice(2)], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 1));
