import type { KnowledgeDocFacts } from "@draftmesh/contracts";
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
} from "yaml";
import { stripMarkers } from "./strip-markers.js";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u;

export const KNOWLEDGE_FRONTMATTER_MAX_BYTES = 64 * 1024;
export const KNOWLEDGE_FRONTMATTER_MAX_DEPTH = 16;
export const KNOWLEDGE_FRONTMATTER_MAX_NODES = 2_048;
export const KNOWLEDGE_VERIFICATION_MAX_EVENTS = 128;

const TYPE_MAX_CHARS = 160;
const STATUS_MAX_CHARS = 64;
const VERSION_MAX_CHARS = 32;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const OFFSET_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

export interface ParsedKnowledgeFrontmatter {
  knowledge?: KnowledgeDocFacts;
  okfVersion?: string;
}

/**
 * Read the source-declared knowledge fields from leading YAML frontmatter.
 * This is deliberately separate from the legacy title/description parser:
 * malformed or unsupported YAML makes these optional facts unknown without
 * changing any existing title, summary, source bytes or read behavior.
 */
export function readKnowledgeFrontmatter(content: string): ParsedKnowledgeFrontmatter {
  const stripped = stripMarkers(content);
  const match = FRONTMATTER_RE.exec(stripped);
  if (match === null || utf8Length(match[0]) > KNOWLEDGE_FRONTMATTER_MAX_BYTES) return {};
  return parseKnowledgeFrontmatter(match[1] ?? "");
}

/** Parse a frontmatter block after its delimiters have been removed. */
export function parseKnowledgeFrontmatter(block: string): ParsedKnowledgeFrontmatter {
  if (utf8Length(block) > KNOWLEDGE_FRONTMATTER_MAX_BYTES) return {};
  try {
    const document = parseDocument(block, {
      version: "1.2",
      schema: "core",
      merge: false,
      uniqueKeys: true,
      resolveKnownTags: false,
      prettyErrors: false,
      logLevel: "silent",
    });
    if (document.errors.length > 0 || document.warnings.length > 0 || !isMap(document.contents)) return {};
    if (!safeAst(document.contents)) return {};

    const root = document.contents;
    const type = boundedString(mapValue(root, "type"), TYPE_MAX_CHARS);
    const status = boundedString(mapValue(root, "status"), STATUS_MAX_CHARS);
    const staleAfter = datetimeString(mapValue(root, "stale_after"));
    const verification = verificationFacts(mapValue(root, "verified"));
    const okfVersion = boundedString(mapValue(root, "okf_version"), VERSION_MAX_CHARS);

    return {
      ...(type !== undefined
        ? {
            knowledge: {
              type,
              ...(status !== undefined ? { status } : {}),
              ...(staleAfter !== undefined ? { staleAfter } : {}),
              ...(verification !== undefined ? { verification } : {}),
            },
          }
        : {}),
      ...(okfVersion !== undefined ? { okfVersion } : {}),
    };
  } catch {
    return {};
  }
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Reject aliases, explicit tags and inputs whose AST exceeds either bound. */
function safeAst(root: Node): boolean {
  let count = 0;
  const visit = (node: Node | null, depth: number): boolean => {
    if (node === null || depth > KNOWLEDGE_FRONTMATTER_MAX_DEPTH) return false;
    count += 1;
    if (count > KNOWLEDGE_FRONTMATTER_MAX_NODES || isAlias(node) || node.tag !== undefined) return false;
    if (isMap(node)) {
      for (const pair of node.items) {
        count += 1;
        if (count > KNOWLEDGE_FRONTMATTER_MAX_NODES || !visitNodePart(pair.key, depth + 1)) return false;
        if (pair.value !== null && !visitNodePart(pair.value, depth + 1)) return false;
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        if (item !== null && !visitNodePart(item, depth + 1)) return false;
      }
    }
    return true;
  };
  const visitNodePart = (value: unknown, depth: number): boolean =>
    isAlias(value) || isMap(value) || isSeq(value) || isScalar(value)
      ? visit(value, depth)
      : false;
  return visit(root, 0);
}

function mapValue(map: YAMLMap<unknown, unknown>, key: string): Node | null | undefined {
  for (const item of map.items as Pair<unknown, unknown>[]) {
    if (isScalar(item.key) && item.key.value === key) {
      const value = item.value;
      return isAlias(value) || isMap(value) || isSeq(value) || isScalar(value) ? value : value === null ? null : undefined;
    }
  }
  return undefined;
}

function scalarString(node: Node | null | undefined): string | undefined {
  if (!isScalar(node) || typeof (node as Scalar).value !== "string") return undefined;
  return (node as Scalar<string>).value;
}

function boundedString(node: Node | null | undefined, maxChars: number): string | undefined {
  const raw = scalarString(node);
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "" || value.length > maxChars || CONTROL_RE.test(value)) return undefined;
  return value;
}

function datetimeString(node: Node | null | undefined): string | undefined {
  const value = scalarString(node)?.trim();
  return value !== undefined && isExactOffsetDateTime(value) ? value : undefined;
}

/** Calendar-valid ISO date-time with an explicit `Z` or numeric offset. */
export function isExactOffsetDateTime(value: string): boolean {
  if (CONTROL_RE.test(value)) return false;
  const match = OFFSET_DATETIME_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function verificationFacts(
  node: Node | null | undefined
): KnowledgeDocFacts["verification"] | undefined {
  if (node === undefined || node === null) return undefined;
  const events = isMap(node) ? [node] : isSeq(node) ? node.items : undefined;
  if (events === undefined || events.length > KNOWLEDGE_VERIFICATION_MAX_EVENTS) return undefined;
  let humanClaim = false;
  for (const event of events) {
    if (event === null || !isMap(event)) return undefined;
    const by = boundedString(mapValue(event, "by"), TYPE_MAX_CHARS);
    const at = datetimeString(mapValue(event, "at"));
    if (by === undefined || at === undefined) return undefined;
    if (by.startsWith("human:") && by.slice("human:".length).trim() !== "") humanClaim = true;
  }
  return { count: events.length, humanClaim };
}
