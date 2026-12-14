#!/usr/bin/env node

// Phase 7 — a deterministic, dependency-free scanner for secrets and hosted
// identifiers. It serves the hygiene units (worklist), the doc units (through
// the doc-claims helper) and the final secret sweep. .gitleaks.toml carries the
// same DraftMesh secret rules for CI.
//
//   node scripts/secret-scan.mjs [--tracked] [--root <dir>]... [--kinds secret,identifier]
//                                [--report <file>] [--exit-zero]
//
// --tracked (the default when no --root is given) scans the git-tracked and
// untracked-but-not-ignored files of the repository containing cwd. --root walks
// a directory (files only; node_modules, .git and symlinks are skipped) and
// reports paths as "<root basename>/<relative path>"; allow lists are matched
// against the path relative to that root.
//
// Stdout carries counts only — never a matched secret. The JSON report holds a
// redacted preview for secret rules, and is refused inside the repository.
//
// Exit 0 = no findings · 1 = findings (0 with --exit-zero) · 2 = usage error.
//
// Every pattern below is assembled from fragments, so this file and its test
// never match their own rules; this file is also skipped by path.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, openSync, readSync, closeSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Fragments

const DM = "draft" + "mesh";
const DOT_COM = "\\." + "com";
const HOST_DOMAIN = DM + DOT_COM; // regex source, escaped dot
const SUPPORT_LOCAL = "sup" + "port";

// ---------------------------------------------------------------------------
// Allow lists

/** Files where the human-contact address may appear. */
export const HUMAN_CONTACT_FILES = Object.freeze([
  "apps/web/src/ui/boot-screens.tsx",
  "apps/web/src/ui/help-panel.tsx",
  "apps/web/src/help/content/**",
  "skills/draftmesh/SKILL.md",
  "README.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
]);

/** Files where a hosted hostname may appear. */
export const HOSTNAME_ALLOWED_FILES = Object.freeze(["README.md", "SECURITY.md"]);

/** Files where the organisation name may appear (copyright). */
export const ORG_NAME_ALLOWED_FILES = Object.freeze(["NOTICE"]);

/**
 * Files where the hosting vendor's name may appear: the self-hosting Terraform templates offer it
 * as one of the clouds a user can deploy to, and the two documents that point at them say so.
 */
export const INFRA_VENDOR_ALLOWED_FILES = Object.freeze(["deploy/terraform/**", "README.md", "docs/configuration.md"]);

/** Paths this scanner never reads (its own rule table, the lockfile). */
const SELF_PATHS = Object.freeze(["scripts/secret-scan.mjs"]);

// ---------------------------------------------------------------------------
// Rules

/** @type {readonly import("./secret-scan.d.mts").ScanRule[]} */
export const SECRET_RULES = Object.freeze([
  {
    id: "dm-token",
    kind: "secret",
    pattern: new RegExp("\\bdm_(?:p" + "at|a" + "gt)_([A-Za-z0-9_-]{32,})", "g"),
    description: "DraftMesh personal or agent token (≥32 url-safe chars, entropy ≥ 3.5)",
  },
  {
    id: "stripe-key",
    kind: "secret",
    pattern: new RegExp("\\bsk_(?:li" + "ve|te" + "st)_[A-Za-z0-9]{16,}", "g"),
    description: "sk_live_ / sk_test_ secret key",
  },
  {
    id: "private-key",
    kind: "secret",
    pattern: new RegExp("-----BEG" + "IN (?:[A-Z0-9]+ )*PRIV" + "ATE KEY-----", "g"),
    description: "PEM private key header",
  },
  {
    id: "aws-access-key",
    kind: "secret",
    pattern: new RegExp("\\b(?:AK" + "IA|AS" + "IA)[A-Z0-9]{16}\\b", "g"),
    description: "AWS access key id",
  },
  {
    id: "github-token",
    kind: "secret",
    pattern: new RegExp("\\b(?:(?:gh" + "p|gh" + "o|gh" + "s)_[A-Za-z0-9]{36,}|git" + "hub_pat_[A-Za-z0-9_]{22,})", "g"),
    description: "GitHub token (ghp_, gho_, ghs_, github_pat_)",
  },
  {
    id: "npm-token",
    kind: "secret",
    pattern: new RegExp("\\bnp" + "m_[A-Za-z0-9]{36,}", "g"),
    description: "npm access token",
  },
  {
    id: "slack-token",
    kind: "secret",
    pattern: new RegExp("\\bxo" + "x[abpr]-[A-Za-z0-9-]{10,}", "g"),
    description: "Slack token",
  },
]);

/** @type {readonly import("./secret-scan.d.mts").ScanRule[]} */
export const IDENTIFIER_RULES = Object.freeze([
  {
    id: "hosted-hostname",
    kind: "identifier",
    pattern: new RegExp("\\b(?:[a-z0-9-]+\\.)*" + HOST_DOMAIN + "\\b", "gi"),
    description: "a hosted DraftMesh hostname (not as the domain of an email)",
  },
  {
    id: "hosted-address",
    kind: "identifier",
    pattern: new RegExp("([A-Za-z0-9._%+-]+)@((?:[a-z0-9-]+\\.)*" + HOST_DOMAIN + ")\\b", "gi"),
    description: "a DraftMesh email address other than the support address",
  },
  {
    id: "support-address",
    kind: "identifier",
    pattern: new RegExp("(?<![A-Za-z0-9._%+-])" + SUPPORT_LOCAL + "@" + HOST_DOMAIN + "\\b", "gi"),
    description: "the support address outside a human-contact surface",
  },
  {
    id: "org-name",
    kind: "identifier",
    pattern: new RegExp("Gor" + "do" + "Labs", "gi"),
    description: "the organisation name outside the copyright notice",
  },
  {
    id: "private-repo",
    kind: "identifier",
    pattern: new RegExp(DM + "_st" + "orage", "g"),
    description: "the private repository name",
  },
  {
    id: "internal-workspace-id",
    kind: "identifier",
    pattern: new RegExp("01M033" + "51BGZ4EF" + "Z0CARE8HGEJ4", "g"),
    description: "the internal docs workspace id",
  },
  {
    id: "workos-client-id",
    kind: "identifier",
    pattern: new RegExp("\\bcli" + "ent_01[A-Z0-9]{24}(?![A-Za-z0-9])", "g"),
    description: "a WorkOS client id",
  },
  {
    id: "infra-vendor",
    kind: "identifier",
    pattern: new RegExp("digital" + "ocean", "gi"),
    description: "the hosting vendor name",
  },
  {
    id: "founder-name",
    kind: "identifier",
    pattern: new RegExp("\\bSc" + "ott\\b", "g"),
    description: "the founder's first name",
  },
]);

const ALL_RULES = Object.freeze([...SECRET_RULES, ...IDENTIFIER_RULES]);
const REDACTED_IDENTIFIERS = new Set(["workos-client-id"]);

// ---------------------------------------------------------------------------
// Paths

/** Glob → RegExp over a repo-relative, "/"-separated path: `**`, `*`, `?`. */
export function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(out + "$");
}

const globCache = new Map();
function matchesAny(file, list) {
  for (const entry of list) {
    if (entry === file) return true;
    if (!/[*?]/.test(entry)) continue;
    let re = globCache.get(entry);
    if (!re) globCache.set(entry, (re = globToRegExp(entry)));
    if (re.test(file)) return true;
  }
  return false;
}

function normalise(file) {
  return file.split(sep).join("/").replace(/^\.\//, "");
}

export function isTestPath(file) {
  const f = normalise(file);
  if (/(^|\/)(test|fixtures|__snapshots__)\//.test(f)) return true;
  return /\.test\./.test(f.slice(f.lastIndexOf("/") + 1));
}

/** Whether `rule` is allowed to match in `file` (repo-relative). */
function allowedIn(ruleId, file) {
  switch (ruleId) {
    case "hosted-hostname":
      return matchesAny(file, HOSTNAME_ALLOWED_FILES);
    case "support-address":
      return isTestPath(file) || matchesAny(file, HUMAN_CONTACT_FILES) || matchesAny(file, HOSTNAME_ALLOWED_FILES);
    case "org-name":
      return matchesAny(file, ORG_NAME_ALLOWED_FILES);
    case "infra-vendor":
      return matchesAny(file, INFRA_VENDOR_ALLOWED_FILES);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Matching

function shannonEntropy(s) {
  if (!s.length) return 0;
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export function redact(value) {
  return value.slice(0, 6) + "…" + "(" + value.length + ")";
}

/** Rule-specific acceptance of a raw regex match. */
function accept(rule, m, line) {
  switch (rule.id) {
    case "dm-token":
      return shannonEntropy(m[1]) >= 3.5;
    case "hosted-hostname":
      return m.index === 0 || line[m.index - 1] !== "@";
    case "hosted-address": {
      const local = m[1].toLowerCase();
      const domain = m[2].toLowerCase();
      return !(local === SUPPORT_LOCAL && domain === DM + ".com");
    }
    default:
      return true;
  }
}

const ALLOW_MARKER = /secret-scan:allow\s+([a-z0-9-]+)/g;

function scanLines(text, file, kinds) {
  const rules = ALL_RULES.filter((r) => kinds.includes(r.kind) && !allowedIn(r.id, file));
  const findings = [];
  let suppressed = 0;
  if (!rules.length) return { findings, suppressed };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let allowed = null;
    for (const rule of rules) {
      for (const m of line.matchAll(rule.pattern)) {
        if (!accept(rule, m, line)) continue;
        if (rule.kind === "secret") {
          if (allowed === null) allowed = new Set([...line.matchAll(ALLOW_MARKER)].map((a) => a[1]));
          if (allowed.has(rule.id)) {
            suppressed++;
            continue;
          }
        }
        const preview = rule.kind === "secret" || REDACTED_IDENTIFIERS.has(rule.id) ? redact(m[0]) : m[0];
        findings.push({ rule: rule.id, kind: rule.kind, file, line: i + 1, preview });
      }
    }
  }
  return { findings, suppressed };
}

export function scanText(text, opts) {
  const kinds = opts.kinds ?? ["secret", "identifier"];
  return scanLines(text, normalise(opts.file), kinds).findings;
}

// ---------------------------------------------------------------------------
// Files

export function trackedFiles(repoRoot) {
  const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

function walk(root) {
  const files = [];
  const visit = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        visit(abs);
      } else if (ent.isFile()) {
        files.push(normalise(relative(root, abs)));
      }
    }
  };
  visit(root);
  return files.sort();
}

const MAX_BYTES = 5 * 1024 * 1024;

/** "text" | "binary" | "large" | "skip" */
function readCandidate(abs) {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return { status: "skip" };
  }
  if (!st.isFile()) return { status: "skip" };
  if (st.size > MAX_BYTES) return { status: "large" };
  const fd = openSync(abs, "r");
  try {
    const head = Buffer.alloc(Math.min(8192, st.size));
    readSync(fd, head, 0, head.length, 0);
    if (head.includes(0)) return { status: "binary" };
  } finally {
    closeSync(fd);
  }
  return { status: "text", text: readFileSync(abs, "utf8") };
}

function skipByPath(rel) {
  return basename(rel) === "pnpm-lock.yaml" || SELF_PATHS.includes(rel);
}

/**
 * Scan a list of targets. Each target is { abs, rel (allow-list path), shown (reported path) }.
 */
function scanTargets(targets, kinds) {
  const findings = [];
  let suppressed = 0;
  let skippedLarge = 0;
  for (const t of targets) {
    if (skipByPath(t.rel)) continue;
    const c = readCandidate(t.abs);
    if (c.status === "large") skippedLarge++;
    if (c.status !== "text") continue;
    const r = scanLines(c.text, t.rel, kinds);
    suppressed += r.suppressed;
    for (const f of r.findings) findings.push({ ...f, file: t.shown });
  }
  return { findings, suppressed, skippedLarge };
}

// ---------------------------------------------------------------------------
// CLI

function gitToplevel(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** realpath of the nearest existing ancestor, with the rest re-appended. */
function realish(p) {
  const abs = resolve(p);
  let cur = abs;
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { tracked: false, roots: [], kinds: ["secret", "identifier"], report: null, exitZero: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      return v;
    };
    if (a === "--tracked") opts.tracked = true;
    else if (a === "--root") opts.roots.push(value());
    else if (a === "--kinds") {
      const ks = value().split(",").map((s) => s.trim()).filter(Boolean);
      if (!ks.length || ks.some((k) => k !== "secret" && k !== "identifier")) {
        throw new UsageError("--kinds takes secret, identifier or both");
      }
      opts.kinds = ks;
    } else if (a === "--report") opts.report = value();
    else if (a === "--exit-zero") opts.exitZero = true;
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (!opts.roots.length) opts.tracked = true;
  return opts;
}

export function main(argv, { cwd = process.cwd(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`secret-scan: ${e.message}\n`);
      return 2;
    }
    throw e;
  }

  const repoRoot = gitToplevel(cwd);
  const scriptRepo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  if (opts.report) {
    const target = realish(resolve(cwd, opts.report));
    const guarded = [repoRoot, scriptRepo].filter(Boolean).map((r) => realish(r));
    if (guarded.some((r) => isInside(target, r))) {
      err("secret-scan: refusing to write the report inside the repository\n");
      return 2;
    }
  }

  if (opts.tracked && !repoRoot) {
    err("secret-scan: --tracked needs a git repository (cwd is not inside one)\n");
    return 2;
  }

  const targets = [];
  if (opts.tracked) {
    for (const rel of trackedFiles(repoRoot)) targets.push({ abs: join(repoRoot, rel), rel, shown: rel });
  }
  const roots = [];
  for (const r of opts.roots) {
    const abs = resolve(cwd, r);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      st = null;
    }
    if (!st || !st.isDirectory()) {
      err(`secret-scan: --root is not a directory: ${r}\n`);
      return 2;
    }
    roots.push(abs);
    const base = basename(abs);
    for (const rel of walk(abs)) targets.push({ abs: join(abs, rel), rel, shown: `${base}/${rel}` });
  }

  const { findings, suppressed, skippedLarge } = scanTargets(targets, opts.kinds);
  const rules = ALL_RULES.filter((r) => opts.kinds.includes(r.kind));
  const counts = {};
  for (const r of rules) counts[r.id] = 0;
  for (const f of findings) counts[f.rule]++;

  if (opts.report) {
    const target = resolve(cwd, opts.report);
    mkdirSync(dirname(target), { recursive: true });
    const report = {
      generatedAt: new Date().toISOString(),
      repoRoot,
      roots,
      counts,
      skippedLarge,
      suppressed,
      findings,
    };
    writeFileSync(target, JSON.stringify(report, null, 2) + "\n");
  }

  for (const r of rules) out(`${r.id}: ${counts[r.id]}\n`);
  out(`${findings.length} findings\n`);
  if (findings.length && !opts.exitZero) return 1;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
