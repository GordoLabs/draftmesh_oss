import type {
  DocListItem,
  KnowledgeDocFacts,
  WorkspaceKnowledgeHint,
} from "@draftmesh/contracts";

export type KnowledgeStatusFilter = "all" | "stable" | "draft" | "deprecated";

export interface KnowledgeGroup {
  type: string | null;
  docs: DocListItem[];
}

function recordOf(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function nonemptyString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/** Optional wire enrichment: malformed fields are ignored, never fatal to the parent row. */
export function parseKnowledgeDocFacts(raw: unknown): KnowledgeDocFacts | undefined {
  const rec = recordOf(raw);
  if (rec === null) return undefined;
  const type = nonemptyString(rec["type"]);
  if (type === undefined) return undefined;
  const out: KnowledgeDocFacts = { type };
  const status = nonemptyString(rec["status"]);
  if (status !== undefined) out.status = status;
  const staleAfter = nonemptyString(rec["staleAfter"]);
  if (staleAfter !== undefined && Number.isFinite(Date.parse(staleAfter))) {
    out.staleAfter = staleAfter;
  }
  const verification = recordOf(rec["verification"]);
  if (
    verification !== null &&
    Number.isInteger(verification["count"]) &&
    (verification["count"] as number) >= 0 &&
    typeof verification["humanClaim"] === "boolean"
  ) {
    out.verification = {
      count: verification["count"] as number,
      humanClaim: verification["humanClaim"] as boolean,
    };
  }
  return out;
}

export function parseWorkspaceKnowledgeHint(raw: unknown): WorkspaceKnowledgeHint | undefined {
  const rec = recordOf(raw);
  if (rec === null || (rec["evidence"] !== "declared" && rec["evidence"] !== "inferred")) {
    return undefined;
  }
  const version = nonemptyString(rec["version"]);
  return {
    evidence: rec["evidence"],
    ...(version === undefined ? {} : { version }),
  };
}

export function knowledgeHintLabel(hint: WorkspaceKnowledgeHint): string {
  if (hint.evidence === "declared") {
    return hint.version === undefined ? "OKF metadata" : `OKF metadata ${hint.version}`;
  }
  return "Knowledge metadata detected";
}

export function isKnowledgeExpired(facts: KnowledgeDocFacts, now: number): boolean {
  if (facts.staleAfter === undefined) return false;
  const deadline = Date.parse(facts.staleAfter);
  return Number.isFinite(deadline) && now >= deadline;
}

export function knowledgeMetadataLines(facts: KnowledgeDocFacts, now: number): string[] {
  const lines = [`Type: ${facts.type}`, `Status: ${facts.status ?? "Not declared"}`];
  if (facts.staleAfter === undefined) lines.push("No expiry declared");
  else lines.push(`${isKnowledgeExpired(facts, now) ? "Expired" : "Expires"}: ${facts.staleAfter}`);
  if (facts.verification?.humanClaim === true) {
    lines.push("From file · Human review claimed in file");
  } else if (facts.verification !== undefined) {
    lines.push(`From file · ${facts.verification.count} verification ${facts.verification.count === 1 ? "event" : "events"} claimed`);
  }
  return lines;
}

export function hasKnowledgeStatusControls(docs: readonly DocListItem[]): boolean {
  return docs.some((doc) => doc.knowledge?.status !== undefined);
}

/** Groups the already-loaded listing. Untyped and reserved root files remain reachable in Other documents. */
export function groupKnowledgeDocs(
  docs: readonly DocListItem[],
  options: { filter: KnowledgeStatusFilter; hideExpired: boolean; now: number; excludePaths?: ReadonlySet<string> }
): KnowledgeGroup[] {
  const byType = new Map<string, DocListItem[]>();
  const other: DocListItem[] = [];
  for (const doc of docs) {
    if (options.excludePaths?.has(doc.path) === true) continue;
    const facts = doc.knowledge;
    const status = facts?.status;
    if (options.filter !== "all" && status !== options.filter) continue;
    if (facts !== undefined && options.hideExpired && isKnowledgeExpired(facts, options.now)) continue;
    if (facts === undefined || doc.path === "index.md" || doc.path === "log.md") {
      other.push(doc);
      continue;
    }
    const rows = byType.get(facts.type) ?? [];
    rows.push(doc);
    byType.set(facts.type, rows);
  }
  const compare = (a: DocListItem, b: DocListItem): number => a.path.localeCompare(b.path);
  const groups: KnowledgeGroup[] = [...byType.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, rows]) => ({ type, docs: rows.sort(compare) }));
  if (other.length > 0) groups.push({ type: null, docs: other.sort(compare) });
  return groups;
}
