export interface ScanRule {
  id: string;
  kind: "secret" | "identifier";
  /** A global (`g`) RegExp: iterate with `matchAll`, or reset `lastIndex` before `exec`/`test`. */
  pattern: RegExp;
  description: string;
}

export interface Finding {
  rule: string;
  kind: "secret" | "identifier";
  /** Repo-relative path ("/"-separated); "<root basename>/<relative path>" for a --root scan. */
  file: string;
  /** 1-based. */
  line: number;
  /** `redact(match)` for secret rules and workos-client-id; the matched text otherwise. */
  preview: string;
}

export declare const SECRET_RULES: readonly ScanRule[];
export declare const IDENTIFIER_RULES: readonly ScanRule[];
/** Files where the one support address may appear (human-contact surfaces). Repo-relative paths or globs. */
export declare const HUMAN_CONTACT_FILES: readonly string[];
/** Files where a hosted DraftMesh hostname may appear: README and SECURITY only. */
export declare const HOSTNAME_ALLOWED_FILES: readonly string[];
/** Files where the organisation name may appear (copyright). */
export declare const ORG_NAME_ALLOWED_FILES: readonly string[];
/** Files where the hosting vendor name may appear: the Terraform templates and the two documents that point at them. */
export declare const INFRA_VENDOR_ALLOWED_FILES: readonly string[];

/**
 * Findings for `text` as if it were the file `opts.file` (repo-relative; allow lists apply to it).
 * `kinds` defaults to both. A secret rule is suppressed on a line carrying
 * `secret-scan:allow <rule-id>`.
 */
export declare function scanText(text: string, opts: { file: string; kinds?: Array<"secret" | "identifier"> }): Finding[];
/** First 6 chars + "…" + "(<len>)". */
export declare function redact(value: string): string;
/** `git ls-files -co --exclude-standard`, de-duplicated and sorted. */
export declare function trackedFiles(repoRoot: string): string[];
/** test/**, ** /test/**, *.test.*, ** /fixtures/**, ** /__snapshots__/** */
export declare function isTestPath(file: string): boolean;
/** `*` (one segment), `**` (any depth) and `?` over a "/"-separated path, anchored. */
export declare function globToRegExp(glob: string): RegExp;
/** The CLI, callable in-process. Returns the exit code. */
export declare function main(
  argv: string[],
  io?: { cwd?: string; out?: (s: string) => void; err?: (s: string) => void },
): number;
