// Bundles both editions. Everything is inlined, so neither carries a node_modules:
//   dist/         the app: main.cjs, preload.cjs and renderer/ (renderer.js, renderer.css, index.html, fonts/)
//   dist-server/  the Deployer server: server.cjs and web/, the same pages for a browser. Only with
//                 --server, which builds nothing else and needs no commit: the server reads its branch.
//
// DRAFTMESH_RELEASE_COMMIT: the commit of this repository that new servers build. It must already be
// pushed. Without it, the newest commit this branch shares with origin/main.
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

export function releaseCommit(env = process.env) {
  const given = env.DRAFTMESH_RELEASE_COMMIT;
  if (given) {
    if (!/^[0-9a-f]{40}$/.test(given)) throw new Error("DRAFTMESH_RELEASE_COMMIT must be a full 40-character commit id (lowercase hex).");
    return given;
  }
  let found = "";
  try {
    found = execFileSync("git", ["merge-base", "HEAD", "origin/main"], { cwd: APP_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    // Reported below.
  }
  if (!/^[0-9a-f]{40}$/.test(found)) {
    throw new Error("Cannot tell which pushed commit new servers should build. Fetch origin/main, or set DRAFTMESH_RELEASE_COMMIT to a commit that is on it.");
  }
  return found;
}

// ssh2 tries these native modules inside try/catch and falls back to JavaScript. A stub that throws
// takes the fallback on every machine, whether or not somebody compiled them here.
const noNativeModules = {
  name: "no-native-modules",
  setup(build) {
    build.onResolve({ filter: /^cpu-features$|\.node$/ }, (args) => ({ path: args.path, namespace: "no-native" }));
    build.onLoad({ filter: /.*/, namespace: "no-native" }, () => ({ contents: 'throw new Error("Native module not bundled");', loader: "js" }));
  },
};

const VERSION = JSON.parse(await fs.readFile(path.join(APP_DIR, "package.json"), "utf8")).version;
const common = { bundle: true, logLevel: "warning", legalComments: "none" };

const nodeProgram = (entry, outfile, define) => esbuild.build({
  ...common,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  plugins: [noNativeModules],
  entryPoints: [entry],
  outfile,
  // CommonJS output has no import.meta.url.
  define: { ...define, "import.meta.url": "__bundleUrl" },
  banner: { js: 'const __bundleUrl = require("node:url").pathToFileURL(__filename).href;' },
});

// Runs in Electron's sandbox, which has "electron" and hardly any of Node: no banner like the one above,
// and no Node module. Anything else stops it, and the window then finds no app behind it.
const preload = (entry, outfile) => esbuild.build({
  ...common, platform: "browser", format: "cjs", target: "chrome140", external: ["electron"], entryPoints: [entry], outfile,
});

const pages = async (entry, page, outdir, target, define = {}) => {
  await esbuild.build({
    ...common,
    platform: "browser",
    format: "iife",
    target,
    jsx: "automatic",
    minify: true,
    entryPoints: { renderer: entry },
    outdir,
    loader: { ".woff2": "file" },
    assetNames: "fonts/[name]-[hash]",
    define: { ...define, "process.env.NODE_ENV": '"production"' },
  });
  await fs.copyFile(page, path.join(outdir, "index.html"));
};

export async function bundle({ srcDir = path.join(APP_DIR, "src"), outDir = path.join(APP_DIR, "dist"), commit = releaseCommit() } = {}) {
  const define = { __RELEASE_COMMIT__: JSON.stringify(commit) };
  await fs.rm(outDir, { recursive: true, force: true });
  await Promise.all([
    nodeProgram(path.join(srcDir, "main/main.ts"), path.join(outDir, "main.cjs"), define),
    preload(path.join(srcDir, "main/preload.ts"), path.join(outDir, "preload.cjs")),
    pages(path.join(srcDir, "renderer/index.tsx"), path.join(srcDir, "../static/index.html"), path.join(outDir, "renderer"), "chrome140", define),
  ]);
  return { outDir, commit };
}

export async function bundleServer({ srcDir = path.join(APP_DIR, "src"), outDir = path.join(APP_DIR, "dist-server") } = {}) {
  await fs.rm(outDir, { recursive: true, force: true });
  await Promise.all([
    nodeProgram(path.join(srcDir, "web/main.ts"), path.join(outDir, "server.cjs"), { __APP_VERSION__: JSON.stringify(VERSION) }),
    pages(path.join(srcDir, "renderer/web.tsx"), path.join(srcDir, "../static/server.html"), path.join(outDir, "web"), ["chrome120", "firefox121", "safari17"]),
  ]);
  await fs.cp(path.join(srcDir, "../static/icons"), path.join(outDir, "web"), { recursive: true });
  return { outDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(await fs.realpath(process.argv[1])).href) {
  const server = process.argv.includes("--server");
  const { outDir, commit } = server ? await bundleServer() : await bundle();
  if (commit) console.log(`New servers build commit ${commit}`);
  for (const entry of (await fs.readdir(outDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    console.log(`${String(Math.ceil((await fs.stat(file)).size / 1024)).padStart(7)} KB  ${path.relative(APP_DIR, file)}`);
  }
}
