// Phase 2 policy globs: a tiny, dependency-free matcher over `/`-separated
// workspace paths and agent ids/names (p2-interfaces §1.1 rule 5).
//
//   `**` as a whole segment  any number of whole segments, including zero
//                            (`a/**/b` matches `a/b`; `**` alone matches everything;
//                            `secret/**` matches `secret` itself)
//   `*`                      any run of characters within one segment (never `/`)
//   `?`                      exactly one character that is not `/`
//   anything else            literal, case-sensitive
//
// A `**` that is NOT a whole segment (`a**b`, `**.md`) is two `*`s: it stays inside
// one segment, the same as gitignore. Matching is whole-string. No braces, no
// character classes, no escapes: `validateGlob` rejects them so a rule file can't
// silently mean something other than it says.
//
// The matcher is a segment-level DP with a linear-backtrack wildcard inside a
// segment — never a regex, because agent names and paths are caller-controlled
// and a backtracking regex would be a ReDoS surface.

/** Whole-string, case-sensitive glob match. Never throws; a non-string argument never matches. */
export function globMatch(pattern: string, value: string): boolean {
  if (typeof pattern !== "string" || typeof value !== "string") return false;
  if (pattern === "**") return true;
  return matchSegments(pattern.split("/"), value.split("/"));
}

/** An error message for a glob a rule file may not contain, or null when it is valid. */
export function validateGlob(pattern: string): string | null {
  if (typeof pattern !== "string") return "glob must be a string";
  if (pattern.length === 0) return "glob must not be empty";
  if (/[{}]/.test(pattern)) return `glob "${pattern}" uses braces, which are not supported`;
  if (/[[\]]/.test(pattern)) return `glob "${pattern}" uses a character class, which is not supported`;
  if (pattern.includes("\\")) return `glob "${pattern}" uses a backslash, which is not supported`;
  if (pattern.startsWith("/")) return `glob "${pattern}" must be workspace-relative (no leading "/")`;
  if (pattern.includes("***")) return `glob "${pattern}" contains "***"`;
  if (pattern.split("/").some((segment) => segment === "..")) {
    return `glob "${pattern}" contains a ".." segment`;
  }
  return null;
}

/** DP over segments: does pat[i..] match val[j..]? */
function matchSegments(pat: readonly string[], val: readonly string[]): boolean {
  const cols = val.length + 1;
  // dp[i * cols + j] === 1  <=>  pat[i..] matches val[j..]
  const dp = new Uint8Array((pat.length + 1) * cols);
  dp[pat.length * cols + val.length] = 1;
  for (let i = pat.length - 1; i >= 0; i -= 1) {
    const segment = pat[i] as string;
    for (let j = val.length; j >= 0; j -= 1) {
      let ok = false;
      if (segment === "**") {
        // match zero segments, or swallow val[j] and stay on this `**`
        ok = dp[(i + 1) * cols + j] === 1 || (j < val.length && dp[i * cols + j + 1] === 1);
      } else if (j < val.length) {
        ok = dp[(i + 1) * cols + j + 1] === 1 && matchSegment(segment, val[j] as string);
      }
      dp[i * cols + j] = ok ? 1 : 0;
    }
  }
  return dp[0] === 1;
}

/** `*` / `?` wildcard match within one segment (neither side contains `/` here). */
function matchSegment(pattern: string, value: string): boolean {
  const p = Array.from(pattern);
  const v = Array.from(value);
  let pi = 0;
  let vi = 0;
  let starP = -1;
  let starV = 0;
  while (vi < v.length) {
    const pc = p[pi];
    if (pc !== undefined && pc !== "*" && (pc === "?" || pc === v[vi])) {
      pi += 1;
      vi += 1;
    } else if (pc === "*") {
      starP = pi;
      starV = vi;
      pi += 1;
    } else if (starP !== -1) {
      pi = starP + 1;
      starV += 1;
      vi = starV;
    } else {
      return false;
    }
  }
  while (p[pi] === "*") pi += 1;
  return pi === p.length;
}
