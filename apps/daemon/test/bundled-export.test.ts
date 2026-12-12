// #613: "Exporting as a PDF is getting a 500 error". The published `draftmesh`
// bundle flattened pdfkit's CommonJS build into an ESM file, where
// `__dirname` does not exist — so `new PDFDocument()` threw
// `ReferenceError: __dirname is not defined` while loading data/Helvetica.afm,
// and the export route answered 500. It never showed in the suite because
// Vitest and tsx load pdfkit from its own directory; only the bundle broke.
//
// #1137: pdfkit 0.20 ships a Node ESM build, which esbuild now picks. It has
// no `__dirname`; it loads the same metrics as
// `createRequire(import.meta.url)("#standard-fonts/Helvetica")`, a package
// `imports` specifier that, flattened, resolves against the BUNDLE's
// package.json and fails. Same 500, invisible to a `__dirname` scan — so the
// guard reads esbuild's metafile for a flattened external and scans for both
// shapes, and the control below runs the flattened bundle to prove the defect
// is real.
//
// So these tests bundle the export path with the build's OWN esbuild options
// (bundle-options.mjs) and run the result under a plain `node`, the way the
// cloud image does (build-cloud.mjs: pdfkit external, installed beside the
// bundle). Hosted-only (#1407), the published CLI package no longer carries
// the export path at all, so the #1178 vendored-`#pdfkit` shape is gone.
//
// #626 added a second thing the bundle cannot carry: the renderer's embedded
// fonts, resolved as `new URL("./fonts/", import.meta.url)` and therefore
// copied beside the bundle by build-cloud.mjs. The probe below mirrors that copy,
// and a control run without it pins that the export fails loudly rather than
// falling back to the standard fonts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as esbuild from "esbuild";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_EXTERNALS, NODE_BUNDLE_OPTIONS, PDFKIT, findInlinedExternals, findUnsafePackageLoad } from "../bundle-options.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageRoot, "..", "..");
const fontsDir = join(repoRoot, "packages", "engine", "src", "export", "fonts");
const ENTRY = 'export { exportDocument } from "@draftmesh/engine/export/export-document";\n';
const BUNDLE = "export-bundle.mjs";

const PROBE = [
  `import { exportDocument } from "./${BUNDLE}";`,
  `const md = "# Title Łódź 日\\n\\nSome **bold** text.\\n\\n| a | b |\\n| - | - |\\n| 1 | 2 |\\n";`,
  `const pdf = await exportDocument(md, "pdf", { title: "Title" });`,
  `const docx = await exportDocument(md, "docx", { title: "Title" });`,
  `process.stdout.write(JSON.stringify({`,
  `  pdf: Buffer.from(pdf.bytes.subarray(0, 5)).toString("latin1"),`,
  `  embedded: Buffer.from(pdf.bytes).includes("+DejaVuSans"),`,
  `  docx: Buffer.from(docx.bytes.subarray(0, 2)).toString("latin1"),`,
  `}));`,
  ``,
].join("\n");

let scratch: string;

beforeAll(async () => {
  scratch = await fs.mkdtemp(join(os.tmpdir(), "draftmesh-bundled-export-"));
});

afterAll(async () => {
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Bundled = { outfile: string; inlined: string[] };

async function bundleExport(outName: string, external: string[]): Promise<Bundled> {
  const outfile = join(scratch, outName);
  const result = await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    stdin: { contents: ENTRY, resolveDir: packageRoot, loader: "ts", sourcefile: "entry.ts" },
    outfile,
    external,
    metafile: true,
  });
  expect(result.warnings).toEqual([]);
  // What the build guard sees: inputs that belong to an external (#1137).
  return { outfile, inlined: findInlinedExternals(result.metafile, DAEMON_EXTERNALS) };
}

/**
 * Mimic an npm install in `dir`: the external resolves from node_modules
 * beside the bundle, and pdfkit's own dependencies resolve from its real path.
 */
async function installBeside(dir: string): Promise<void> {
  const pdfkitReal = await fs.realpath(join(repoRoot, "packages", "engine", "node_modules", PDFKIT));
  await fs.mkdir(join(dir, "node_modules"), { recursive: true });
  await fs.symlink(pdfkitReal, join(dir, "node_modules", PDFKIT), "dir");
}

async function runProbe(dir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const probe = join(dir, "probe.mjs");
  await fs.writeFile(probe, PROBE);
  return new Promise((resolve) => {
    execFile(process.execPath, [probe], { cwd: dir }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : 1, stdout, stderr });
    });
  });
}

describe("the bundled export path (#613, #626)", () => {
  let outfile: string;
  let inlined: string[];

  beforeAll(async () => {
    ({ outfile, inlined } = await bundleExport(BUNDLE, DAEMON_EXTERNALS));
  }, 120_000);

  it("keeps pdfkit external and leaves no package-relative load in the bundle", async () => {
    const text = await fs.readFile(outfile, "utf8");
    expect(inlined).toEqual([]);
    expect(findUnsafePackageLoad(text)).toBeNull();
    // Left as an import for the installed package to satisfy, not inlined.
    expect(text).toContain(`"${PDFKIT}"`);
  });

  it("renders a PDF and a Word file under plain node, with the fonts copied beside the bundle", async () => {
    await installBeside(scratch);
    // What build-cloud.mjs does for dist/cloud: the renderer finds ./fonts/ next to the
    // file it was bundled into.
    await fs.cp(fontsDir, join(scratch, "fonts"), { recursive: true });

    const run = await runProbe(scratch);
    expect(run.stderr).not.toContain("__dirname");
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ pdf: "%PDF-", embedded: true, docx: "PK" });
  }, 60_000);

  it("fails loudly when the fonts are not beside the bundle (#626)", async () => {
    // A bundle without its fonts/ is a packaging bug; the export must say so,
    // never fall back to the standard fonts that garbled every non-Latin
    // character.
    const bare = join(scratch, "no-fonts");
    await fs.mkdir(bare, { recursive: true });
    await fs.copyFile(outfile, join(bare, BUNDLE));
    await installBeside(bare);

    const run = await runProbe(bare);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("PDF export fonts are missing");
    expect(run.stderr).toContain("DejaVuSans.ttf");
  }, 60_000);

  it("detects the defect when pdfkit is bundled, and the defect is real (control for the build guard, #613, #1137)", async () => {
    const withPdfkit = await bundleExport(
      "export-bundle-inlined.mjs",
      DAEMON_EXTERNALS.filter((name) => name !== PDFKIT)
    );
    // Both build guards fire: the metafile names pdfkit's own files as
    // inputs, and the text scan finds the package-relative load it flattened
    // (pdfkit 0.20: a runtime require of its "#standard-fonts/*" imports).
    expect(withPdfkit.inlined.length).toBeGreaterThan(0);
    expect(withPdfkit.inlined.every((input) => input.includes(`node_modules/${PDFKIT}/`))).toBe(true);
    expect(findUnsafePackageLoad(await fs.readFile(withPdfkit.outfile, "utf8"))).not.toBeNull();

    // And what the guards prevent: run under plain node WITH the DejaVu fonts
    // beside it, so the failure cannot be the missing-fonts refusal, the
    // flattened pdfkit cannot construct a document at all.
    const inlinedDir = join(scratch, "inlined");
    await fs.mkdir(inlinedDir, { recursive: true });
    await fs.copyFile(withPdfkit.outfile, join(inlinedDir, BUNDLE));
    await fs.cp(fontsDir, join(inlinedDir, "fonts"), { recursive: true });
    const run = await runProbe(inlinedDir);
    expect(run.code).toBe(1);
    expect(run.stderr).not.toContain("PDF export fonts are missing");
    expect(run.stdout).toBe("");
  }, 120_000);

  it("scans for both package-relative load shapes, and only those (#613, #1137)", () => {
    // pdfkit <= 0.19's CJS shape, which 0.20 no longer produces: kept so the
    // next CJS dependency that reads beside its __dirname is still refused.
    expect(findUnsafePackageLoad('var a = 1;\nvar afm = fs.readFileSync(__dirname + "/data/Helvetica.afm");\n')).toContain("__dirname");
    expect(findUnsafePackageLoad('Helvetica: () => require$1("#standard-fonts/Helvetica"),')).not.toBeNull();
    expect(findUnsafePackageLoad("const m = require2('#internal/x');")).not.toBeNull();
    // Not a defect: a static import of a "#" specifier (resolved by the
    // importing package's own `imports`); a typeof-guarded __filename; an
    // ordinary bare require through the banner shim.
    expect(findUnsafePackageLoad('import PDFDocument from "#pdfkit";')).toBeNull();
    expect(findUnsafePackageLoad('typeof __filename !== "undefined" ? __filename : ""')).toBeNull();
    expect(findUnsafePackageLoad('const os = require("node:os");')).toBeNull();
  });
});
