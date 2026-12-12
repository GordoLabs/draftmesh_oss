/**
 * Issue #1675: the pre-fix `definitionLines` / `definitionsUsedBy` from
 * `src/docs/summary-text.ts`, kept verbatim for the differential test ONLY.
 * Never import this from production code. It scans every definition line for
 * every candidate paragraph (candidates × lines), which is what #1675 removed.
 */
const DEFINITION_LINE_RE = /^ {0,3}\[([^\]]+)\]:/u;

export function legacyDefinitionLines(paragraphs: readonly string[]): string[] {
  const out: string[] = [];
  for (const para of paragraphs) {
    if (!para.includes("]:")) continue;
    for (const line of para.split(/\r?\n/u)) {
      if (DEFINITION_LINE_RE.test(line)) out.push(line);
    }
  }
  return out;
}

function normalizeLabel(label: string): string {
  return label.replace(/\s+/gu, " ").trim().toLowerCase();
}

export function legacyDefinitionsUsedBy(candidate: string, lines: readonly string[]): string[] {
  if (lines.length === 0 || !candidate.includes("[")) return [];
  const haystack = normalizeLabel(candidate);
  const out: string[] = [];
  for (const line of lines) {
    const m = DEFINITION_LINE_RE.exec(line);
    if (m === null) continue;
    if (haystack.includes(`[${normalizeLabel(m[1] ?? "")}]`)) out.push(line);
  }
  return out;
}
