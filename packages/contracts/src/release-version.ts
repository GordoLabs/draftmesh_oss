// Issue #1165: the one copy of DraftMesh's version comparison, shared by the
// CLI (`doctor`, `status`, `update`), the daemon's listing reader and the
// local web app's Settings line (spec specs/local-update-notice-design.md D6).
//
// Moved here from apps/daemon/src/cli/doctor.ts so the three surfaces can never
// disagree about whether a version is newer.

interface ParsedVersion {
  core: readonly [bigint, bigint, bigint];
  prerelease: readonly string[] | null;
}

/** SemVer 2.0.0, strictly: no leading zeros, optional prerelease and build metadata. */
export function parseVersion(value: string): ParsedVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (match === null) return null;
  const coreText = match.slice(1, 4) as [string, string, string];
  if (coreText.some((part) => part.length > 1 && part.startsWith("0"))) return null;
  const prerelease = match[4]?.split(".") ?? null;
  if (prerelease?.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return { core: coreText.map((part) => BigInt(part)) as [bigint, bigint, bigint], prerelease };
}

/** SemVer precedence, ignoring build metadata; null means one side is not comparable. */
export function compareVersions(left: string, right: string): -1 | 0 | 1 | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < a.core.length; index += 1) {
    if (a.core[index]! < b.core[index]!) return -1;
    if (a.core[index]! > b.core[index]!) return 1;
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const aPart = a.prerelease[index];
    const bPart = b.prerelease[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return BigInt(aPart) < BigInt(bPart) ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

