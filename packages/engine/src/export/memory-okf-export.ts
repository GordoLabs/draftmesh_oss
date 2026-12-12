// Portable Open Knowledge Format export for Memory workspaces (issue #850).
//
// This module owns selection and rendering, but not authentication. Its optional
// evidence provider is a host boundary: it receives only the exact documents
// already captured through the caller-authorized DocStore and returns checked
// facts. Source frontmatter can never populate authenticated OKF fields.

import { isAlias, isMap, isScalar, isSeq, parseDocument, stringify } from "yaml";
import type { DocError, DocResult } from "../docs/doc-store.js";
import { stripMarkers } from "../docs/strip-markers.js";
import type { MemoryExportStore } from "./memory-export.js";

export const MEMORY_OKF_LIST_LIMIT = 10_000;
export const MEMORY_OKF_SOURCE_LIMIT = 500;
export const MEMORY_OKF_FILE_LIMIT = 1_000;
export const MEMORY_OKF_BYTE_LIMIT = 2 * 1024 * 1024;
export const MEMORY_OKF_SOURCE_BYTE_LIMIT = 2 * 1024 * 1024;
export const MEMORY_OKF_FRONTMATTER_BYTE_LIMIT = 64 * 1024;
const FRONTMATTER_NODE_LIMIT = 2_048;
const FRONTMATTER_DEPTH_LIMIT = 16;
const LIST_PAGE_SIZE = 200;
const encoder = new TextEncoder();

export interface MemoryOkfSourceReceipt {
  path: string;
  versionId: string;
  /** The complete, unmodified bytes returned by the authorized store read. */
  content: string;
  contentHash?: string;
}

export interface MemoryOkfActorEvent {
  by: string;
  at: string;
}

export interface MemoryOkfCheckedEvidence {
  generated?: MemoryOkfActorEvent;
  verified?: readonly MemoryOkfActorEvent[];
}

export interface MemoryOkfEvidenceResult {
  complete: boolean;
  documents: Readonly<Record<string, MemoryOkfCheckedEvidence>>;
}

export type MemoryOkfEvidenceProvider = (
  sources: readonly MemoryOkfSourceReceipt[]
) => Promise<MemoryOkfEvidenceResult>;

export interface MemoryOkfExport {
  format: "okf";
  okfVersion: "0.2";
  files: Record<string, string>;
  provenance: {
    mode: "hosted" | "local";
    complete: boolean;
  };
}

export interface MemoryOkfExportOptions {
  mode: "hosted" | "local";
  evidence?: MemoryOkfEvidenceProvider;
}

type SelectedKind = "guide" | "memory_summary" | "topic_summary" | "live" | "proposed" | "archived";
interface SelectedPath {
  kind: SelectedKind;
  topic?: string;
}

/** Build one deterministic, complete file map. No failure returns partial files. */
export async function buildMemoryOkfExport(
  store: MemoryExportStore,
  options: MemoryOkfExportOptions
): Promise<DocResult<MemoryOkfExport>> {
  const selected = new Map<string, SelectedPath>();
  const seenListedPaths = new Set<string>();
  const seenCursors = new Set<string>();
  let listed = 0;
  let cursor: string | null = null;

  do {
    const page = await store.list({ pageSize: LIST_PAGE_SIZE, cursor });
    if (!page.ok) return page;
    listed += page.value.docs.length;
    if (listed > MEMORY_OKF_LIST_LIMIT) {
      return refused(`memory OKF export listing exceeds ${MEMORY_OKF_LIST_LIMIT} documents`);
    }
    for (const doc of page.value.docs) {
      const classification = classifyOkfSourcePath(doc.path);
      if (classification === null) continue;
      if (seenListedPaths.has(doc.path)) {
        return refused(`memory OKF export contains a duplicate source path: ${doc.path}`);
      }
      seenListedPaths.add(doc.path);
      selected.set(doc.path, classification);
    }
    const next = page.value.nextCursor;
    if (next !== null) {
      if (seenCursors.has(next)) return refused("memory OKF export listing returned a repeated cursor");
      seenCursors.add(next);
    }
    cursor = next;
  } while (cursor !== null);

  if (selected.size > MEMORY_OKF_SOURCE_LIMIT) {
    return refused(`memory OKF export contains more than ${MEMORY_OKF_SOURCE_LIMIT} source documents`);
  }

  const selectedPaths = [...selected.keys()].sort(compareText);
  const receipts: MemoryOkfSourceReceipt[] = [];
  let capturedBytes = 0;
  for (const path of selectedPaths) {
    const read = await store.read(path);
    if (!read.ok) return read;
    if (read.value.encoding !== "text") return serverError(`memory OKF export document is not text: ${path}`);
    capturedBytes += encoder.encode(read.value.content).byteLength;
    if (capturedBytes > MEMORY_OKF_SOURCE_BYTE_LIMIT) {
      return refused(`memory OKF export captured sources exceed ${MEMORY_OKF_SOURCE_BYTE_LIMIT} bytes`);
    }
    receipts.push({
      path,
      versionId: read.value.versionId,
      content: read.value.content,
      ...(read.value.contentHash === undefined ? {} : { contentHash: read.value.contentHash }),
    });
  }

  let evidence: MemoryOkfEvidenceResult = { complete: false, documents: {} };
  if (options.mode === "hosted" && options.evidence !== undefined) {
    try {
      const evidenceReceipts = Object.freeze(receipts.map((receipt) => Object.freeze({ ...receipt })));
      const candidate = await options.evidence(evidenceReceipts);
      if (!validEvidenceResult(candidate, new Set(selectedPaths))) {
        return serverError("memory OKF export evidence provider returned invalid facts");
      }
      evidence = candidate;
    } catch {
      // Hosted audit is best effort. Source content remains complete and trust
      // stays absent when the serving host cannot finish its evidence lookup.
      evidence = { complete: false, documents: {} };
    }
  }

  const files = new Map<string, string>();
  try {
    for (const receipt of receipts) {
      const classification = selected.get(receipt.path) as SelectedPath;
      const rendered = renderConcept(receipt, classification, evidence.documents[receipt.path]);
      if (!addFile(files, receipt.path, rendered)) {
        return refused(`memory OKF export has an unsafe or colliding output path: ${receipt.path}`);
      }
    }
  } catch (error) {
    if (error instanceof FrontmatterLimitError) return refused(error.message);
    throw error;
  }
  for (const [path, content] of buildIndexes(files, selected)) {
    if (!addFile(files, path, content)) {
      return refused(`memory OKF export has a generated/source path collision: ${path}`);
    }
  }
  if (files.size > MEMORY_OKF_FILE_LIMIT) {
    return refused(`memory OKF export contains more than ${MEMORY_OKF_FILE_LIMIT} files`);
  }

  const orderedFiles: Record<string, string> = {};
  let contentBytes = 0;
  for (const path of [...files.keys()].sort(compareText)) {
    const content = files.get(path) as string;
    contentBytes += encoder.encode(content).byteLength;
    if (contentBytes > MEMORY_OKF_BYTE_LIMIT) {
      return refused(`memory OKF export file contents exceed ${MEMORY_OKF_BYTE_LIMIT} bytes`);
    }
    orderedFiles[path] = content;
  }
  const envelope: MemoryOkfExport = {
    format: "okf",
    okfVersion: "0.2",
    files: orderedFiles,
    provenance: {
      mode: options.mode,
      complete: options.mode === "hosted" && evidence.complete,
    },
  };
  if (encoder.encode(JSON.stringify(envelope)).byteLength > MEMORY_OKF_BYTE_LIMIT) {
    return refused(`memory OKF export serialized envelope exceeds ${MEMORY_OKF_BYTE_LIMIT} bytes`);
  }
  return { ok: true, value: envelope };
}

/** Client-safe full wire validator shared by the browser and CLI. */
export function isMemoryOkfExport(value: unknown): value is MemoryOkfExport {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ["format", "okfVersion", "files", "provenance"])) return false;
  if (value.format !== "okf" || value.okfVersion !== "0.2" || !isPlainObject(value.files)) return false;
  if (!isPlainObject(value.provenance) || !hasOnlyKeys(value.provenance, ["mode", "complete"])) return false;
  if (value.provenance.mode !== "hosted" && value.provenance.mode !== "local") return false;
  if (typeof value.provenance.complete !== "boolean") return false;
  if (value.provenance.mode === "local" && value.provenance.complete) return false;

  const entries = Object.entries(value.files);
  if (entries.length === 0 || entries.length > MEMORY_OKF_FILE_LIMIT) return false;
  const folded = new Set<string>();
  const normalizedPaths: string[] = [];
  let contentBytes = 0;
  for (const [path, content] of entries) {
    if (!isSafeFilePath(path) || typeof content !== "string") return false;
    const key = normalizedFileKey(path);
    if (folded.has(key)) return false;
    folded.add(key);
    normalizedPaths.push(key);
    contentBytes += encoder.encode(content).byteLength;
    if (contentBytes > MEMORY_OKF_BYTE_LIMIT) return false;
  }
  normalizedPaths.sort(compareText);
  if (normalizedPaths.some((path, index) => normalizedPaths[index + 1]?.startsWith(`${path}/`) === true)) return false;
  return Object.hasOwn(value.files, "index.md") &&
    encoder.encode(JSON.stringify(value)).byteLength <= MEMORY_OKF_BYTE_LIMIT;
}

function classifyOkfSourcePath(path: string): SelectedPath | null {
  if (!isSafeFilePath(path)) return null;
  if (path === "MEMORY.md") return { kind: "guide" };
  if (path === "memory/README.md") return { kind: "memory_summary" };
  const parts = path.split("/");
  if (parts[0] !== "memory") return null;
  if (parts[1] === "archive") {
    if (parts.length === 3 && isEntryFile(parts[2] as string)) return { kind: "archived" };
    if (parts.length === 4 && isTopic(parts[2] as string) && isEntryFile(parts[3] as string)) {
      return { kind: "archived", topic: parts[2] };
    }
    return null;
  }
  if (!isTopic(parts[1] ?? "")) return null;
  const topic = parts[1] as string;
  if (parts.length === 3 && parts[2] === "README.md") return { kind: "topic_summary", topic };
  if (parts.length === 3 && isEntryFile(parts[2] as string)) return { kind: "live", topic };
  if (parts.length === 4 && parts[2] === "proposed" && isEntryFile(parts[3] as string)) {
    return { kind: "proposed", topic };
  }
  return null;
}

function isTopic(value: string): boolean {
  return value.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value !== "archive" && value !== "proposed";
}

function isEntryFile(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u.test(value);
}

function renderConcept(
  receipt: MemoryOkfSourceReceipt,
  selected: SelectedPath,
  evidence: MemoryOkfCheckedEvidence | undefined
): string {
  const stripped = stripMarkers(receipt.content);
  const source = extractFrontmatter(stripped);
  const metadata: Record<string, unknown> = {
    type: selected.kind === "guide" ? "Memory Guide" :
      selected.kind === "memory_summary" || selected.kind === "topic_summary" ? "Memory Summary" : "Memory",
  };
  for (const key of ["title", "description"] as const) {
    const value = source.fields[key];
    if (typeof value === "string") metadata[key] = value;
  }
  if (selected.topic !== undefined) metadata.tags = [selected.topic];
  if (typeof source.fields.source === "string") metadata.sources = [{ resource: source.fields.source }];
  metadata.status = selected.kind === "proposed" ? "draft" : selected.kind === "archived" ? "deprecated" : "stable";
  if (evidence?.generated !== undefined) metadata.generated = evidence.generated;
  if (evidence?.verified !== undefined && evidence.verified.length > 0) {
    metadata.verified = dedupeEvents(evidence.verified);
  }
  if (source.raw !== undefined) metadata.draftmesh_source_frontmatter = source.raw;
  // The pinned reference consumer closes frontmatter at any trimmed `---`
  // line, even inside a YAML block scalar. JSON-style quoted strings keep
  // source delimiters/newlines inert while preserving their exact values.
  const yaml = stringify(metadata, {
    lineWidth: 0, defaultKeyType: "PLAIN", defaultStringType: "QUOTE_DOUBLE", doubleQuotedAsJSON: true,
  }).trimEnd().replace(/[\u0085\u2028\u2029]/gu, value => `\\u${value.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `---\n${yaml}\n---\n${source.body}`;
}

function extractFrontmatter(content: string): { fields: Record<string, unknown>; raw?: string; body: string } {
  const open = content.startsWith("---\n") ? 4 : content.startsWith("---\r\n") ? 5 : 0;
  if (open === 0) return { fields: {}, body: content };
  const closeRe = /^---[ \t]*(?:\r?\n|$)/gmu;
  closeRe.lastIndex = open;
  const close = closeRe.exec(content);
  if (close === null) return { fields: {}, body: content };
  const yamlText = content.slice(open, close.index);
  if (encoder.encode(yamlText).byteLength > MEMORY_OKF_FRONTMATTER_BYTE_LIMIT) {
    throw new FrontmatterLimitError(`memory OKF export frontmatter exceeds ${MEMORY_OKF_FRONTMATTER_BYTE_LIMIT} bytes`);
  }
  try {
    const document = parseDocument(yamlText, { uniqueKeys: true });
    if (document.errors.length > 0) return { fields: {}, body: content };
    if (!yamlTreeWithinLimits(document.contents)) {
      throw new FrontmatterLimitError("memory OKF export frontmatter exceeds structural limits");
    }
    if (!isMap(document.contents)) return { fields: {}, body: content };
    const fields: Record<string, unknown> = {};
    for (const key of ["title", "description", "source"] as const) {
      const node = document.contents.get(key, true);
      if (isScalar(node) && typeof node.value === "string") fields[key] = node.value;
    }
    return {
      fields,
      raw: content.slice(0, close.index + close[0].length),
      body: content.slice(close.index + close[0].length),
    };
  } catch (error) {
    if (error instanceof FrontmatterLimitError) throw error;
    return { fields: {}, body: content };
  }
}

class FrontmatterLimitError extends Error {}

function yamlTreeWithinLimits(root: unknown): boolean {
  let nodes = 0;
  const walk = (value: unknown, depth: number): boolean => {
    if (value === null || value === undefined) return true;
    nodes += 1;
    if (nodes > FRONTMATTER_NODE_LIMIT || depth > FRONTMATTER_DEPTH_LIMIT) return false;
    if (isScalar(value) || isAlias(value)) return true; // aliases are never resolved or trusted
    if (isSeq(value)) return value.items.every((item) => walk(item, depth + 1));
    if (isMap(value)) {
      return value.items.every((pair) => walk(pair.key, depth + 1) && walk(pair.value, depth + 1));
    }
    return true;
  };
  return walk(root, 0);
}

function buildIndexes(
  sourceFiles: ReadonlyMap<string, string>,
  selected: ReadonlyMap<string, SelectedPath>
): Map<string, string> {
  const indexes = new Map<string, string>();
  const topics = new Set<string>();
  let hasArchive = false;
  for (const info of selected.values()) {
    if (info.topic !== undefined && info.kind !== "archived") topics.add(info.topic);
    if (info.kind === "archived") hasArchive = true;
  }
  const rootLines = [
    "---",
    'okf_version: "0.2"',
    "---",
    "# DraftMesh Memory",
    "",
    "This bundle includes current, proposed and archived Memory documents. Source citations and source metadata are author supplied. Review fields appear only where this serving host could substantiate them for the exported content. They record review, not a guarantee that an observation is correct.",
    "",
  ];
  if (sourceFiles.has("MEMORY.md")) rootLines.push("- [Memory guide](MEMORY.md)");
  if (sourceFiles.has("memory/README.md")) rootLines.push("- [Memory summary](memory/README.md)");
  for (const topic of [...topics].sort(compareText)) rootLines.push(`- [${topic}](memory/${topic}/index.md)`);
  if (hasArchive) rootLines.push("- [Archive](memory/archive/index.md)");
  indexes.set("index.md", `${rootLines.join("\n")}\n`);

  const memoryChildren = [...topics].sort(compareText).map((topic) => `- [${topic}](${topic}/index.md)`);
  if (hasArchive) memoryChildren.push("- [Archive](archive/index.md)");
  indexes.set("memory/index.md", `# Memory\n\n${memoryChildren.join("\n")}\n`);

  for (const topic of [...topics].sort(compareText)) {
    const prefix = `memory/${topic}/`;
    const direct = [...sourceFiles.keys()]
      .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .sort(compareText);
    const proposed = [...sourceFiles.keys()].filter((path) => path.startsWith(`${prefix}proposed/`)).sort(compareText);
    const lines = [`# ${topic}`, ""];
    for (const path of direct) lines.push(`- [${path.slice(prefix.length)}](${path.slice(prefix.length)})`);
    if (proposed.length > 0) lines.push("- [Proposed](proposed/index.md)");
    indexes.set(`${prefix}index.md`, `${lines.join("\n")}\n`);
    if (proposed.length > 0) {
      indexes.set(`${prefix}proposed/index.md`, directoryIndex("Proposed", proposed, `${prefix}proposed/`));
    }
  }
  if (hasArchive) {
    const archived = [...sourceFiles.keys()].filter((path) => path.startsWith("memory/archive/")).sort(compareText);
    const archiveTopics = new Set(archived.map((path) => path.split("/")).filter((parts) => parts.length === 4).map((parts) => parts[2] as string));
    const direct = archived.filter((path) => path.split("/").length === 3);
    const lines = ["# Archive", ""];
    for (const path of direct) lines.push(`- [${path.slice("memory/archive/".length)}](${path.slice("memory/archive/".length)})`);
    for (const topic of [...archiveTopics].sort(compareText)) lines.push(`- [${topic}](${topic}/index.md)`);
    indexes.set("memory/archive/index.md", `${lines.join("\n")}\n`);
    for (const topic of [...archiveTopics].sort(compareText)) {
      const prefix = `memory/archive/${topic}/`;
      indexes.set(`${prefix}index.md`, directoryIndex(topic, archived.filter((path) => path.startsWith(prefix)), prefix));
    }
  }
  return indexes;
}

function directoryIndex(title: string, paths: readonly string[], prefix: string): string {
  return `# ${title}\n\n${paths.map((path) => `- [${path.slice(prefix.length)}](${path.slice(prefix.length)})`).join("\n")}\n`;
}

function addFile(files: Map<string, string>, path: string, content: string): boolean {
  if (!isSafeFilePath(path) || files.has(path)) return false;
  const folded = normalizedFileKey(path);
  if ([...files.keys()].some((candidate) => {
    const other = normalizedFileKey(candidate);
    return other === folded || other.startsWith(`${folded}/`) || folded.startsWith(`${other}/`);
  })) return false;
  files.set(path, content);
  return true;
}

function isSafeFilePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/u.test(path)) return false;
  return path.split("/").every((part) =>
    part !== "" && part !== "." && part !== ".." && !part.startsWith(".") && !part.includes(":") &&
    part !== "__proto__" && part !== "prototype" && part !== "constructor"
  );
}

function normalizedFileKey(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase("en-US");
}

function validEvidenceResult(value: unknown, selected: ReadonlySet<string>): value is MemoryOkfEvidenceResult {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ["complete", "documents"])) return false;
  if (typeof value.complete !== "boolean" || !isPlainObject(value.documents)) return false;
  for (const [path, fact] of Object.entries(value.documents)) {
    if (!selected.has(path) || !isPlainObject(fact) || !hasAllowedKeys(fact, ["generated", "verified"])) return false;
    if (fact.generated !== undefined && !validActorEvent(fact.generated)) return false;
    if (fact.verified !== undefined && (!Array.isArray(fact.verified) || !fact.verified.every(validActorEvent))) return false;
  }
  return true;
}

function validActorEvent(value: unknown): value is MemoryOkfActorEvent {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ["by", "at"])) return false;
  if (typeof value.by !== "string" || !/^(?:human|process):[^\s\u0000-\u001f\u007f]+$/u.test(value.by)) return false;
  if (typeof value.at !== "string") return false;
  const date = new Date(value.at);
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value.at;
}

function dedupeEvents(events: readonly MemoryOkfActorEvent[]): MemoryOkfActorEvent[] {
  const unique = new Map(events.map((event) => [`${event.at}\0${event.by}`, event]));
  return [...unique.values()].sort((a, b) => compareText(a.at, b.at) || compareText(a.by, b.by));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) && allowed.every((key) => Object.hasOwn(value, key));
}

function hasAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function refused(detail: string): DocResult<never> {
  const error: DocError = { code: "bad_request", detail };
  return { ok: false, error };
}

function serverError(detail: string): DocResult<never> {
  const error: DocError = { code: "server_error", detail };
  return { ok: false, error };
}
