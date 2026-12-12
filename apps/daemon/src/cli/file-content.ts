import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { diffIndices } from "node-diff3";
import { exactQuoteOccurrences } from "@draftmesh/engine/docs/quote-occurrences";

export interface ReadLedgerEntry {
  workspaceId: string;
  docPath: string;
  sourcePath: string;
  versionId: string;
  readAt: string;
  /**
   * sha256 of the scratch file's bytes as DraftMesh left them: what `doc read
   * --out` wrote, or what `doc save --from` sent. Absent on rows written
   * before #1153. A file whose bytes no longer match holds edits of its own.
   */
  sha256?: string;
}

export interface ReadLedger {
  get(workspaceId: string, docPath: string, sourcePath: string): Promise<ReadLedgerEntry | undefined>;
  /** Every row for this scratch file, whichever document it holds. */
  forSource(sourcePath: string): Promise<ReadLedgerEntry[]>;
  /**
   * #1153: the file's current bytes were carried to DraftMesh without a new
   * base (`doc suggest --from`). Re-hashes this file's existing rows and
   * leaves every `versionId` alone; best effort, like `put`.
   */
  markCarried(sourcePath: string, sha256: string): Promise<void>;
  /**
   * Reported, never thrown: the caller's own work has already succeeded by the
   * time this runs, so a state dir it may not write to — a harness sandbox
   * confined to the workspace, epic #383 T4.2 — must not undo it.
   *
   * `stalePriorVersionId` is the sharp edge. A failed write leaves the FILE
   * untouched, so an older row for the same key survives and a later `get`
   * returns it: `--from` then quietly uses a base the person never read,
   * instead of the refusal that names `--base`. When that is the situation the
   * caller has to say so, which is why this is not a bare boolean.
   */
  put(entry: ReadLedgerEntry): Promise<ReadLedgerPutResult>;
}

export interface ReadLedgerPutResult {
  /** The entry is on disk and a later `get` will return it. */
  persisted: boolean;
  /** Not persisted, and a DIFFERENT row for this key survived and will be read instead. */
  stalePriorVersionId?: string;
}

interface LedgerFile {
  /**
   * #1155: the agent this ledger belongs to, so a save refused for want of a
   * base can name the agent whose read it did find. Additive; absent on
   * ledgers written before it.
   */
  agentName?: string;
  entries: ReadLedgerEntry[];
}

function isLedgerEntry(row: unknown): row is ReadLedgerEntry {
  if (row === null || typeof row !== "object") return false;
  const rec = row as Record<string, unknown>;
  return (
    typeof rec["workspaceId"] === "string" &&
    typeof rec["docPath"] === "string" &&
    typeof rec["sourcePath"] === "string" &&
    typeof rec["versionId"] === "string" &&
    typeof rec["readAt"] === "string" &&
    (rec["sha256"] === undefined || typeof rec["sha256"] === "string")
  );
}

function ledgerKey(workspaceId: string, docPath: string, sourcePath: string): string {
  return `${workspaceId}\u0000${docPath}\u0000${sourcePath}`;
}

function agentKey(agentName: string): string {
  return crypto.createHash("sha256").update(agentName).digest("hex");
}

export function createReadLedger(stateDir: string, agentName: string): ReadLedger {
  const dir = path.join(stateDir, "cli", "reads");
  const file = path.join(dir, `${agentKey(agentName)}.json`);
  const read = async (): Promise<LedgerFile> => {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed === null || typeof parsed !== "object") return { entries: [] };
      const rows = (parsed as Record<string, unknown>)["entries"];
      if (!Array.isArray(rows)) return { entries: [] };
      return { entries: rows.filter(isLedgerEntry) };
    } catch {
      return { entries: [] };
    }
  };
  const write = async (value: LedgerFile): Promise<boolean> => {
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      const body: LedgerFile = { agentName, entries: value.entries };
      await fs.writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
      await fs.rename(temporary, file);
      return true;
    } catch {
      return false;
    }
  };
  return {
    async get(workspaceId, docPath, sourcePath) {
      const key = ledgerKey(workspaceId, docPath, sourcePath);
      return (await read()).entries.find(
        (entry) => ledgerKey(entry.workspaceId, entry.docPath, entry.sourcePath) === key
      );
    },
    async forSource(sourcePath) {
      return (await read()).entries.filter((entry) => entry.sourcePath === sourcePath);
    },
    async markCarried(sourcePath, sha256) {
      const current = await read();
      if (!current.entries.some((entry) => entry.sourcePath === sourcePath)) return;
      await write({
        entries: current.entries.map((entry) => (entry.sourcePath === sourcePath ? { ...entry, sha256 } : entry)),
      });
    },
    async put(entry) {
      const current = await read();
      const key = ledgerKey(entry.workspaceId, entry.docPath, entry.sourcePath);
      const prior = current.entries.find(
        (candidate) => ledgerKey(candidate.workspaceId, candidate.docPath, candidate.sourcePath) === key
      );
      const entries = [
        entry,
        ...current.entries.filter(
          (candidate) => ledgerKey(candidate.workspaceId, candidate.docPath, candidate.sourcePath) !== key
        ),
      ].slice(0, 256);
      if (await write({ entries })) return { persisted: true };
      return prior !== undefined && prior.versionId !== entry.versionId
        ? { persisted: false, stalePriorVersionId: prior.versionId }
        : { persisted: false };
    },
  };
}

/** #1155: a read of this file recorded under a different agent's ledger. */
export interface OtherAgentRead {
  /** That ledger's agent, or null for a ledger written before #1155. */
  agentName: string | null;
}

/**
 * #1155: `doc save --from` found no read of this file in its own agent's
 * ledger. Look for one in the other agents' ledgers, so the refusal can name
 * the mismatch. Diagnostic only: the caller never uses what it finds as a
 * base. Unreadable or malformed siblings are skipped silently.
 */
export async function findOtherAgentRead(
  stateDir: string,
  agentName: string,
  workspaceId: string,
  docPath: string,
  sourcePath: string
): Promise<OtherAgentRead | null> {
  const dir = path.join(stateDir, "cli", "reads");
  const own = `${agentKey(agentName)}.json`;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  let best: { readAt: string; found: OtherAgentRead } | null = null;
  for (const name of names) {
    if (!name.endsWith(".json") || name === own) continue;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
      if (parsed === null || typeof parsed !== "object") continue;
      const record = parsed as Record<string, unknown>;
      const rows = record["entries"];
      if (!Array.isArray(rows)) continue;
      const match = rows.find(
        (row): row is ReadLedgerEntry =>
          isLedgerEntry(row) &&
          row.workspaceId === workspaceId &&
          row.docPath === docPath &&
          row.sourcePath === sourcePath
      );
      if (match === undefined) continue;
      const owner = record["agentName"];
      const found: OtherAgentRead = {
        agentName: typeof owner === "string" && owner.length > 0 && owner !== agentName ? owner : null,
      };
      if (best === null || match.readAt > best.readAt) best = { readAt: match.readAt, found };
    } catch {
      continue;
    }
  }
  return best?.found ?? null;
}

export function scratchSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

interface DiffChunk {
  buffer1: [number, number];
  buffer2: [number, number];
}

export interface SuggestionHunk {
  quote: string;
  replacement: string;
  spliceByteOffset: number;
  originalLine: number;
}

function internBoth(left: readonly string[], right: readonly string[]): [number[], number[]] {
  const ids = new Map<string, number>();
  const encode = (lines: readonly string[]): number[] =>
    lines.map((line) => {
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      return id;
    });
  return [encode(left), encode(right)];
}

function markerLine(lines: readonly string[]): boolean {
  return lines.some((line) => line.includes("<!-- @draftmesh"));
}

interface ExpandedSuggestionHunk extends SuggestionHunk {
  sourceStartLine: number;
  sourceEndLine: number;
}

function serializeLines(
  lines: readonly string[],
  start: number,
  end: number,
  trailing: boolean
): string {
  const value = lines.slice(start, end).join("\n");
  return trailing && end > start ? `${value}\n` : value;
}

function lineOffset(lines: readonly string[], line: number): number {
  let offset = 0;
  for (let index = 0; index < line; index += 1) offset += (lines[index]?.length ?? 0) + 1;
  return offset;
}

function expandUnique(
  original: string,
  originalLines: readonly string[],
  editedLines: readonly string[],
  chunk: DiffChunk
): ExpandedSuggestionHunk {
  const [baseStart, baseLength] = chunk.buffer1;
  const [editedStart, editedLength] = chunk.buffer2;
  let start = baseStart;
  let end = baseStart + baseLength;

  // Removing the final line must also remove the delimiter that precedes it.
  // Internal deletions naturally carry their trailing delimiter below.
  if (editedLength === 0 && baseLength > 0 && end === originalLines.length && start > 0) {
    start -= 1;
  }

  const value = (): { quote: string; replacement: string } => {
    const trailing = end < originalLines.length;
    const replacementLines = [
      ...originalLines.slice(start, baseStart),
      ...editedLines.slice(editedStart, editedStart + editedLength),
      ...originalLines.slice(baseStart + baseLength, end),
    ];
    return {
      quote: serializeLines(originalLines, start, end, trailing),
      replacement: serializeLines(replacementLines, 0, replacementLines.length, trailing),
    };
  };

  let projected = value();
  while ((projected.quote.length === 0 || exactQuoteOccurrences(original, projected.quote).length !== 1)) {
    if (start > 0) start -= 1;
    else if (end < originalLines.length) end += 1;
    else {
      throw new Error("A changed hunk could not be anchored uniquely in the original document.");
    }
    projected = value();
  }

  if (markerLine(originalLines.slice(start, end)) || markerLine(projected.replacement.split("\n"))) {
    throw new Error(
      "A changed hunk touches a <!-- @draftmesh… --> marker line. Marker bytes belong to DraftMesh; reread and edit only the surrounding prose."
    );
  }
  return {
    ...projected,
    spliceByteOffset: lineOffset(originalLines, start),
    originalLine: start + 1,
    sourceStartLine: start,
    sourceEndLine: end,
  };
}

function mergeChunks(left: DiffChunk, right: DiffChunk): DiffChunk {
  const baseStart = Math.min(left.buffer1[0], right.buffer1[0]);
  const baseEnd = Math.max(
    left.buffer1[0] + left.buffer1[1],
    right.buffer1[0] + right.buffer1[1]
  );
  const editedStart = Math.min(left.buffer2[0], right.buffer2[0]);
  const editedEnd = Math.max(
    left.buffer2[0] + left.buffer2[1],
    right.buffer2[0] + right.buffer2[1]
  );
  return {
    buffer1: [baseStart, baseEnd - baseStart],
    buffer2: [editedStart, editedEnd - editedStart],
  };
}

/** Line hunks with unique source anchors, safe for one suggest_edit call each. */
export function buildSuggestionHunks(original: string, edited: string): SuggestionHunk[] {
  if (original === edited) return [];
  const originalLines = original.split("\n");
  const editedLines = edited.split("\n");
  const [left, right] = internBoth(originalLines, editedLines);
  const chunks: DiffChunk[] = diffIndices(left, right).map((chunk) => ({
    buffer1: [chunk.buffer1[0], chunk.buffer1[1]],
    buffer2: [chunk.buffer2[0], chunk.buffer2[1]],
  }));
  for (;;) {
    const expanded = chunks.map((chunk) =>
      expandUnique(original, originalLines, editedLines, chunk)
    );
    const overlap = expanded.findIndex(
      (hunk, index) => index > 0 && hunk.sourceStartLine < expanded[index - 1]!.sourceEndLine
    );
    if (overlap === -1) {
      return expanded.map((hunk) => ({
        quote: hunk.quote,
        replacement: hunk.replacement,
        spliceByteOffset: hunk.spliceByteOffset,
        originalLine: hunk.originalLine,
      }));
    }
    chunks.splice(overlap - 1, 2, mergeChunks(chunks[overlap - 1]!, chunks[overlap]!));
  }
}

export function formatDryRunHunks(hunks: readonly SuggestionHunk[]): string {
  if (hunks.length === 0) return "No changes.";
  return hunks
    .map(
      (hunk, index) =>
        `Hunk ${index + 1} (line ${hunk.originalLine})\n- ${hunk.quote}\n+ ${hunk.replacement}`
    )
    .join("\n\n");
}
