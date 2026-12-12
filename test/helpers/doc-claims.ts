// Helpers the Phase 7 doc tests share to check a document's claims against the
// source at HEAD: fenced blocks, DRAFTMESH_* environment variables, `draftmesh`
// CLI invocations, MCP tool names, error codes, config snippets, relative links
// and hosted identifiers. Each doc test pairs these with its own claims table.
//
// Every repo read is rooted at REPO_ROOT (computed from this file's URL), so the
// helpers work whatever vitest's cwd is.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OssConfig } from "../../apps/daemon/src/oss/types.js";

export const REPO_ROOT: string = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]+$/, "");

export function readRepoFile(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

// ---------------------------------------------------------------------------
// Markdown structure

interface Fence {
  /** 0-based index of the opening fence line. */
  open: number;
  /** 0-based index of the closing fence line, or lines.length when unterminated. */
  close: number;
  lang: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function scanFences(lines: readonly string[]): Fence[] {
  const out: Fence[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = FENCE_OPEN.exec(lines[i]!);
    // A backtick fence's info string may not itself contain a backtick.
    if (m === null || (m[1]![0] === "`" && m[2]!.includes("`"))) {
      i += 1;
      continue;
    }
    const marker = m[1]!;
    const info = m[2]!.trim();
    const lang = (info.split(/\s+/)[0] ?? "").replace(/^\{\.?|\}$/g, "");
    const closeRe = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !closeRe.test(lines[j]!)) j += 1;
    out.push({ open: i, close: j, lang });
    i = j + 1;
  }
  return out;
}

/** Fenced code blocks (``` and ~~~), with the 1-based line of the opening fence. Unterminated fences run to EOF. */
export function fencedBlocks(md: string, lang?: string): Array<{ lang: string; body: string; line: number }> {
  const lines = md.split(/\r?\n/);
  const blocks = scanFences(lines).map((f) => ({
    lang: f.lang,
    body: lines.slice(f.open + 1, f.close).join("\n"),
    line: f.open + 1,
  }));
  return lang === undefined ? blocks : blocks.filter((b) => b.lang === lang);
}

/** The markdown with every fenced block's lines blanked (line count kept). */
function withoutFences(md: string): string {
  const lines = md.split(/\r?\n/);
  for (const f of scanFences(lines)) {
    for (let k = f.open; k <= Math.min(f.close, lines.length - 1); k += 1) lines[k] = "";
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Environment variables

const DOC_ENV_RE = /DRAFTMESH_(?:[A-Z0-9_]|<[A-Z0-9_]+>)+/g;
const SOURCE_ENV_RE = /DRAFTMESH_[A-Z0-9_]+/g;

/** DRAFTMESH_* tokens in the doc; a <NAME> template segment is kept literally (DRAFTMESH_WORKSPACE_<NAME>_STORE). */
export function envVarsInDoc(md: string): string[] {
  const seen = new Set<string>();
  for (const m of md.matchAll(DOC_ENV_RE)) seen.add(m[0]);
  return [...seen];
}

// `:(glob)` so `*` does not cross `/` (apps/daemon/*.mjs is top-level only).
const SOURCE_GLOBS = [
  ":(glob)apps/*/src/**/*.ts",
  ":(glob)packages/*/src/**/*.ts",
  ":(glob)packages/stores/*/src/**/*.ts",
  ":(glob)apps/daemon/*.mjs",
];

function isTestFile(rel: string): boolean {
  return /\.test\.[cm]?[jt]sx?$/.test(rel) || /(^|\/)(test|__tests__|fixtures)\//.test(rel);
}

let sourceEnvCache: Set<string> | undefined;

/** DRAFTMESH_* string literals in non-test source under apps/<app>/src, packages/<pkg>/src, packages/stores/<store>/src (and apps/daemon/*.mjs). */
export function envVarsInSource(): Set<string> {
  if (sourceEnvCache !== undefined) return new Set(sourceEnvCache);
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", ...SOURCE_GLOBS], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const found = new Set<string>();
  for (const rel of listed.split("\n")) {
    if (rel === "" || isTestFile(rel)) continue;
    const abs = join(REPO_ROOT, rel);
    if (!existsSync(abs)) continue;
    for (const m of readFileSync(abs, "utf8").matchAll(SOURCE_ENV_RE)) found.add(m[0]);
  }
  sourceEnvCache = found;
  return new Set(found);
}

/** True when the doc token exists in source; a template matches by its fixed prefix and suffix. */
export function envVarBacked(token: string, source: Set<string>): boolean {
  const lt = token.indexOf("<");
  if (lt === -1) return source.has(token);
  // DRAFTMESH_WORKSPACE_<NAME>_STORE: source builds it as a template literal,
  // `DRAFTMESH_WORKSPACE_${…}_STORE`, whose literal head the source scan keeps
  // as DRAFTMESH_WORKSPACE_. Match on that fixed prefix; a prefix no longer than
  // DRAFTMESH_ itself would match anything and prove nothing.
  const prefix = token.slice(0, lt);
  if (prefix.length <= "DRAFTMESH_".length) return false;
  for (const s of source) {
    if (s.startsWith(prefix)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// CLI invocations

const SHELL_LANGS = new Set(["sh", "bash", "console", "shell", "zsh"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function invocationIn(segment: string): string[] | null {
  const tokens = segment.trim().split(/\s+/).filter((t) => t !== "");
  let i = 0;
  if (tokens[i] === "$" || tokens[i] === "%") i += 1;
  while (i < tokens.length && ENV_ASSIGN.test(tokens[i]!)) i += 1;
  if (tokens[i] === "npx" || tokens[i] === "pnpx") {
    i += 1;
    while (i < tokens.length && tokens[i]!.startsWith("-")) i += 1;
  }
  const head = tokens[i];
  if (head === undefined || !(head === "draftmesh" || /^draftmesh@[\w.^~-]+$/.test(head))) return null;
  const argv: string[] = [];
  for (const t of tokens.slice(i + 1)) {
    if (t.startsWith("#")) break;
    argv.push(t);
  }
  return argv;
}

function invocationsInCommandText(text: string): string[][] {
  const out: string[][] = [];
  // Join backslash continuations, then split each line into simple commands.
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const line of joined.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    for (const segment of line.split(/&&|\|\||;|\|/)) {
      const argv = invocationIn(segment);
      if (argv !== null) out.push(argv);
    }
  }
  return out;
}

/** argv after `draftmesh` / `npx draftmesh` in sh|bash|console|shell fences and in inline code. */
export function cliInvocationsInDoc(md: string): string[][] {
  const out: string[][] = [];
  for (const block of fencedBlocks(md)) {
    if (SHELL_LANGS.has(block.lang)) out.push(...invocationsInCommandText(block.body));
  }
  for (const m of withoutFences(md).matchAll(/(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g)) {
    out.push(...invocationsInCommandText(m[2]!));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Source-backed name sets

/** CLI_COMMANDS names (apps/daemon/src/cli/command.ts). */
export async function cliCommandNames(): Promise<string[]> {
  const { CLI_COMMANDS } = await import("../../apps/daemon/src/cli/command.js");
  return CLI_COMMANDS.map((c) => c.name);
}

/** Every MCP tool name at HEAD: the server registers from the registry's TOOL_DESCRIPTORS. */
export async function mcpToolNames(): Promise<Set<string>> {
  const { TOOL_DESCRIPTORS } = await import("../../packages/mcp/src/registry.js");
  return new Set<string>(TOOL_DESCRIPTORS.map((d) => d.name));
}

/** The contracts error-code table at HEAD (the keys of SYNC_ERRORS). */
export async function errorCodes(): Promise<Set<string>> {
  const { SYNC_ERRORS } = await import("../../packages/contracts/src/errors.js");
  return new Set(Object.keys(SYNC_ERRORS));
}

/** Writes yaml as <tmp>/draftmesh.config.yml and runs loadOssConfig({ cwd: tmp, env: {} }); rejects with ConfigError. */
export async function loadConfigYaml(yaml: string): Promise<OssConfig> {
  const { loadOssConfig } = await import("../../apps/daemon/src/oss/config.js");
  const dir = mkdtempSync(join(tmpdir(), "dm-doc-claims-"));
  try {
    writeFileSync(join(dir, "draftmesh.config.yml"), yaml);
    return await loadOssConfig({ cwd: dir, env: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Links and identifiers

/** Relative link targets ("](path)" without a scheme), anchors stripped. */
export function relativeLinks(md: string): string[] {
  const seen = new Set<string>();
  for (const m of md.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    const raw = m[1]!;
    if (raw.startsWith("#") || raw.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) continue;
    const target = raw.replace(/[?#].*$/, "");
    if (target !== "") seen.add(target);
  }
  return [...seen];
}

interface SecretScanModule {
  scanText(
    text: string,
    opts: { file: string; kinds?: Array<"secret" | "identifier"> },
  ): Array<{ rule: string; line: number; file: string }>;
}

/** Fails with every hosted hostname or address found (via scripts/secret-scan.mjs IDENTIFIER_RULES). */
export function hostedIdentifierFindings(file: string, text: string): string[] {
  // Loaded on first call, not at import: scripts/secret-scan.mjs is written by a
  // sibling unit and may not exist when this helper is imported. require() of an
  // ES module is synchronous on Node >= 22.12 (the module must not use top-level
  // await), which keeps this helper's signature synchronous.
  const require = createRequire(import.meta.url);
  const scan = require(join(REPO_ROOT, "scripts", "secret-scan.mjs")) as SecretScanModule;
  return scan.scanText(text, { file, kinds: ["identifier"] }).map((f) => `${f.file}:${f.line} ${f.rule}`);
}
