// Bundles the app into dist/: main.cjs, preload.cjs and renderer/ (renderer.js, renderer.css,
// index.html, fonts/). Everything is inlined, so the packaged app carries no node_modules.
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

export async function bundle({ srcDir = path.join(APP_DIR, "src"), outDir = path.join(APP_DIR, "dist"), commit = releaseCommit() } = {}) {
  const common = {
    bundle: true,
    logLevel: "warning",
    legalComments: "none",
    define: { __RELEASE_COMMIT__: JSON.stringify(commit) },
  };
  const node = { ...common, platform: "node", format: "cjs", target: "node24", external: ["electron"] };
  await fs.rm(outDir, { recursive: true, force: true });
  await Promise.all([
    esbuild.build({
      ...node,
      entryPoints: [path.join(srcDir, "main/main.ts")],
      outfile: path.join(outDir, "main.cjs"),
      plugins: [noNativeModules],
      // CommonJS output has no import.meta.url.
      define: { ...common.define, "import.meta.url": "__bundleUrl" },
      banner: { js: 'const __bundleUrl = require("node:url").pathToFileURL(__filename).href;' },
    }),
    esbuild.build({ ...node, entryPoints: [path.join(srcDir, "main/preload.ts")], outfile: path.join(outDir, "preload.cjs") }),
    esbuild.build({
      ...common,
      platform: "browser",
      format: "iife",
      target: "chrome140",
      jsx: "automatic",
      minify: true,
      entryPoints: { renderer: path.join(srcDir, "renderer/index.tsx") },
      outdir: path.join(outDir, "renderer"),
      loader: { ".woff2": "file" },
      assetNames: "fonts/[name]-[hash]",
      define: { ...common.define, "process.env.NODE_ENV": '"production"' },
    }),
  ]);
  await fs.copyFile(path.join(srcDir, "../static/index.html"), path.join(outDir, "renderer/index.html"));
  return { outDir, commit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(await fs.realpath(process.argv[1])).href) {
  const { outDir, commit } = await bundle();
  console.log(`New servers build commit ${commit}`);
  for (const entry of (await fs.readdir(outDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    console.log(`${String(Math.ceil((await fs.stat(file)).size / 1024)).padStart(7)} KB  ${path.relative(APP_DIR, file)}`);
  }
}
