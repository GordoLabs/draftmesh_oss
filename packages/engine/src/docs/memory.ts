// ---------------------------------------------------------------------------
// Agent memory: the shape of a memory workspace, and `remember` (issue #707,
// spec specs/agent-memory-design.md D1–D3).
//
// A memory workspace is plain markdown (D2):
//
//   MEMORY.md                         the entry document, human-owned
//   memory/README.md                  optional: describes the folder
//   memory/<topic>/README.md          the topic's CURATED summary
//   memory/<topic>/<date>-<slug>.md   one ENTRY = one file (remember writes these)
//   memory/<topic>/proposed/<…>.md    entries awaiting a person (policy "propose")
//   memory/archive/…                  what consolidation retired
//
// Everything here is pure except `rememberEntry`, whose only I/O is the
// DocStore it is handed — so every byte it writes goes through that store's
// own `save`, and therefore through every decorator the host composed onto it
// (the credential tripwire in ./credential-scan.ts above all). It never
// writes any other way.
// ---------------------------------------------------------------------------

import type { AgentMemoryPolicy, RememberBody, RememberResult } from "@draftmesh/contracts";
import { MEMORY_ENTRY_MAX_BYTES, MEMORY_TOPIC_SLUG_MAX } from "@draftmesh/contracts";
import type { DocPrincipal, DocResult, DocStore } from "./doc-store.js";

/** The entry document at the workspace root. */
export const MEMORY_ENTRY_DOC = "MEMORY.md";
/** The folder holding every topic. */
export const MEMORY_DIR = "memory";
/** A topic's sub-folder of entries awaiting a person. */
export const MEMORY_PROPOSED_DIR = "proposed";
/** `memory/archive/`: what consolidation retired (excluded from recall). */
export const MEMORY_ARCHIVE_DIR = "archive";
/** A topic's curated summary — and `memory/README.md`, the folder's. */
export const MEMORY_TOPIC_README = "README.md";

const TOPIC_SLUG_MAX = MEMORY_TOPIC_SLUG_MAX;
const TITLE_SLUG_MAX = 64;
/** Same-day slug collisions tried before `remember` gives up. */
const MAX_SUFFIX = 100;

/**
 * Topic names that would land an entry somewhere it does not belong:
 * `memory/archive/…` reads as retired, and `proposed` is the pending folder's
 * own name.
 */
const RESERVED_TOPICS: ReadonlySet<string> = new Set([MEMORY_ARCHIVE_DIR, MEMORY_PROPOSED_DIR]);

// ---------------------------------------------------------------------------
// Slugs
// ---------------------------------------------------------------------------

/**
 * The rules of `skillSlugFromName` (contracts/workspace-kind.ts), plus a
 * diacritic fold so "Déjà vu" slugs as `deja-vu` rather than `d-j-vu`:
 * lowercase, `[a-z0-9-]`, runs collapsed, dashes trimmed, capped, and `""`
 * when nothing survives.
 */
function slugify(input: string, max: number): string {
  const slug = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug.slice(0, max).replace(/-+$/, "");
}

/** A topic folder name: `[a-z0-9-]`, ≤ 48, `""` when nothing is slug-able. */
export function slugMemoryTopic(input: string): string {
  return slugify(input, TOPIC_SLUG_MAX);
}

/** An entry's file-name slug: `[a-z0-9-]`, ≤ 64, `""` when nothing is slug-able. */
export function slugMemoryTitle(input: string): string {
  return slugify(input, TITLE_SLUG_MAX);
}

/** True for a topic slug `remember` refuses (`archive`, `proposed`). */
export function isReservedMemoryTopic(topic: string): boolean {
  return RESERVED_TOPICS.has(topic);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** `YYYY-MM-DD` of `date` in UTC. */
function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface MemoryEntryPathInput {
  /** An already-slugged topic. */
  topic: string;
  /** The entry's title; slugged here. */
  title: string;
  date: Date;
  proposed: boolean;
  /** 1 (or absent) = no suffix; 2+ appends `-<n>` before `.md`. */
  suffix?: number;
}

/**
 * `memory/<topic>/<YYYY-MM-DD>-<slug>.md`, or under `…/proposed/` — with
 * `-<n>` before `.md` for the n-th same-day collision (n ≥ 2).
 */
export function memoryEntryPath(input: MemoryEntryPathInput): string {
  const suffix = input.suffix !== undefined && input.suffix >= 2 ? `-${Math.floor(input.suffix)}` : "";
  const file = `${utcDay(input.date)}-${slugMemoryTitle(input.title)}${suffix}.md`;
  return input.proposed
    ? `${MEMORY_DIR}/${input.topic}/${MEMORY_PROPOSED_DIR}/${file}`
    : `${MEMORY_DIR}/${input.topic}/${file}`;
}

export type MemoryPathKind =
  | "entry"
  | "proposed"
  | "archived"
  | "topic_readme"
  | "memory_readme"
  | "entry_doc"
  | "other";

export interface MemoryPathClass {
  kind: MemoryPathKind;
  /** The topic folder, for entry / proposed / topic_readme (and archived, when nested). */
  topic?: string;
}

/** `<YYYY-MM-DD>-<slug>.md`, the slug in the shape `slugMemoryTitle` mints. */
const ENTRY_FILE_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

/**
 * What a workspace-relative path is in a memory workspace's layout (D2). A
 * path that is absolute, carries a backslash, or has an empty / `.` / `..`
 * segment is `other` — never classified into the layout.
 */
export function classifyMemoryPath(path: string): MemoryPathClass {
  if (path === "" || path.startsWith("/") || path.includes("\\")) return { kind: "other" };
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return { kind: "other" };
  if (segments.length === 1) {
    return path === MEMORY_ENTRY_DOC ? { kind: "entry_doc" } : { kind: "other" };
  }
  if (segments[0] !== MEMORY_DIR) return { kind: "other" };
  const second = segments[1] as string;
  if (segments.length === 2) {
    return second === MEMORY_TOPIC_README ? { kind: "memory_readme" } : { kind: "other" };
  }
  if (second === MEMORY_ARCHIVE_DIR) {
    return segments.length >= 4 ? { kind: "archived", topic: segments[2] as string } : { kind: "archived" };
  }
  if (RESERVED_TOPICS.has(second)) return { kind: "other" };
  const topic = second;
  if (segments.length === 3) {
    const file = segments[2] as string;
    if (file === MEMORY_TOPIC_README) return { kind: "topic_readme", topic };
    if (ENTRY_FILE_RE.test(file)) return { kind: "entry", topic };
    return { kind: "other" };
  }
  if (segments.length === 4 && segments[2] === MEMORY_PROPOSED_DIR && ENTRY_FILE_RE.test(segments[3] as string)) {
    return { kind: "proposed", topic };
  }
  return { kind: "other" };
}

export function isMemoryEntryPath(path: string): boolean {
  return classifyMemoryPath(path).kind === "entry";
}

export function isMemoryProposedPath(path: string): boolean {
  return classifyMemoryPath(path).kind === "proposed";
}

export function isMemoryArchivedPath(path: string): boolean {
  return classifyMemoryPath(path).kind === "archived";
}

// ---------------------------------------------------------------------------
// The entry document (D2 frontmatter)
// ---------------------------------------------------------------------------

export interface MemoryEntryFields {
  title: string;
  description: string;
  topic: string;
  /** ISO-8601 instant. */
  remembered: string;
  /** Rendered by the host from the RESOLVED principal (`renderMemoryBy`). */
  by: string;
  source?: string;
  body: string;
}

export interface ParsedMemoryEntry {
  title?: string;
  description?: string;
  topic?: string;
  remembered?: string;
  by?: string;
  source?: string;
  body: string;
}

const FRONTMATTER_KEYS = ["title", "description", "topic", "remembered", "by", "source"] as const;
type FrontmatterKey = (typeof FRONTMATTER_KEYS)[number];

/** CR/LF and every other control character → one space; runs collapsed; trimmed. */
function singleLine(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A leading char YAML would read as syntax rather than as a plain scalar. */
const YAML_SPECIAL_START_RE = /^[-?:,[\]{}#&*!|>'"%@`]/;

/**
 * One frontmatter value, single-line, quoted when YAML (or the map's own
 * `key: value` reader) would misread it bare: a `:`, a ` #` comment opener,
 * or a YAML-special first character.
 *
 * Quoting prefers the form the workspace map reads back EXACTLY — its reader
 * (workspace-map.ts `readFrontmatter`) strips one pair of quotes and unescapes
 * nothing. So: JSON-style double quotes when nothing inside needs escaping;
 * else YAML single quotes (backslashes and `"` are literal there) when the
 * value has no `'`; else JSON double quotes as the last resort.
 */
function frontmatterValue(raw: string): string {
  const value = singleLine(raw);
  if (!value.includes(":") && !value.includes(" #") && !YAML_SPECIAL_START_RE.test(value)) return value;
  const json = JSON.stringify(value);
  if (json.slice(1, -1) === value) return json;
  if (!value.includes("'")) return `'${value}'`;
  return json;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // not JSON — fall through to a plain strip
    }
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/** The D2 entry document: frontmatter, an H1 of the title, the body. */
export function renderMemoryEntry(fields: MemoryEntryFields): string {
  const lines = ["---"];
  lines.push("type: Memory");
  lines.push(`title: ${frontmatterValue(fields.title)}`);
  lines.push(`description: ${frontmatterValue(fields.description)}`);
  lines.push(`topic: ${frontmatterValue(fields.topic)}`);
  lines.push(`remembered: ${frontmatterValue(fields.remembered)}`);
  lines.push(`by: ${frontmatterValue(fields.by)}`);
  if (fields.source !== undefined && singleLine(fields.source) !== "") {
    lines.push(`source: ${frontmatterValue(fields.source)}`);
  }
  lines.push("---");
  const body = fields.body.replace(/\s+$/, "");
  return `${lines.join("\n")}\n# ${singleLine(fields.title)}\n\n${body}\n`;
}

const FRONTMATTER_LINE_RE = /^(title|description|topic|remembered|by|source)[ \t]*:[ \t]*(.*)$/;

/**
 * Read an entry back: column-zero `key: value` lines from a leading `---`
 * block (quoted values unquoted), and the body after it. When the body opens
 * with `# <title>` matching the frontmatter title (the shape
 * `renderMemoryEntry` writes), that heading and the blank line after it are
 * not part of the body, so render → parse round-trips. A document with no
 * leading block is all body.
 */
export function parseMemoryEntry(content: string): ParsedMemoryEntry {
  const text = content.replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (lines[0] !== "---") return { body: text };
  const close = lines.indexOf("---", 1);
  if (close === -1) return { body: text };
  const out: ParsedMemoryEntry = { body: "" };
  for (const line of lines.slice(1, close)) {
    const m = FRONTMATTER_LINE_RE.exec(line);
    if (m === null) continue;
    const key = m[1] as FrontmatterKey;
    const value = unquote((m[2] ?? "").trim());
    if (out[key] === undefined) out[key] = value;
  }
  let rest = lines.slice(close + 1);
  if (out.title !== undefined && rest[0] === `# ${out.title}`) {
    rest = rest.slice(1);
    if (rest[0] === "") rest = rest.slice(1);
  }
  let body = rest.join("\n");
  if (body.endsWith("\n")) body = body.slice(0, -1);
  out.body = body;
  return out;
}

// ---------------------------------------------------------------------------
// Small renderers
// ---------------------------------------------------------------------------

/**
 * The first sentence of `text`: up to the first `.`/`!`/`?` that ends a
 * sentence (followed by whitespace or the end — so `build.mjs` does not end
 * one) or the first line break, whitespace-collapsed, clamped to `max`
 * characters including a trailing `…`.
 */
export function firstSentence(text: string, max = 200): string {
  const trimmed = text.replace(/^\s+/, "");
  const newline = trimmed.indexOf("\n");
  const line = (newline === -1 ? trimmed : trimmed.slice(0, newline)).replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s|$)/.exec(line);
  const sentence = end === null ? line : line.slice(0, end.index + 1);
  if (sentence.length <= max) return sentence;
  if (max <= 1) return "…".slice(0, Math.max(0, max));
  let cut = max - 1;
  const code = sentence.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // never split a surrogate pair
  return `${sentence.slice(0, cut).replace(/\s+$/, "")}…`;
}

export interface MemoryByInput {
  actorName: string;
  actorKind: "agent" | "user";
  /** The person an agent acts for, when there is one. */
  onBehalfOf?: string;
}

/** `Aria (agent) for Dana Reyes` · `Aria (agent)` · `Dana Reyes`. */
export function renderMemoryBy(input: MemoryByInput): string {
  const name = singleLine(input.actorName);
  if (input.actorKind === "user") return name;
  const behalf = input.onBehalfOf === undefined ? "" : singleLine(input.onBehalfOf);
  return behalf === "" ? `${name} (agent)` : `${name} (agent) for ${behalf}`;
}

/** UTF-8 bytes of an entry's body text. */
export function memoryEntryBodyBytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** True past the 4 KB body cap (`memory_entry_too_large`). */
export function isMemoryEntryTooLarge(text: string): boolean {
  return memoryEntryBodyBytes(text) > MEMORY_ENTRY_MAX_BYTES;
}

// ---------------------------------------------------------------------------
// Scaffold
// ---------------------------------------------------------------------------

/** The one-line placeholder a new topic's README starts as. */
export function topicReadmePlaceholder(topic: string): string {
  return `What we currently believe about ${topic}. Nothing consolidated yet.\n`;
}

const MEMORY_DOC = `# Memory

This is personal or team memory: what agents and people have learned while working, including facts
about our systems, decisions and the reasons for them, and lessons we do not
want to learn twice. Agents read it before they work and add to it as they go.

## How we use it

- Each topic is a folder under \`memory/\`. One file there is one memory: a
  short, dated, attributed note.
- Agents add memories with the \`remember\` tool on the DraftMesh MCP
  connector. Depending on this workspace's memory
  policy they land at once, or in the topic's \`proposed/\` folder for a
  person to accept or reject.
- Keep a memory short. Write a document for anything longer and remember a
  pointer to it. Never put keys, tokens or passwords in a memory.

## Two kinds of trust

- A topic's \`README.md\` is what we currently believe, consolidated and
  curated by people. Read it first.
- An entry file is one agent's or person's observation. It may be stale,
  partial or wrong until someone folds it into the README.

## Retracting a memory

Delete the entry file, or move it under \`memory/archive/\`. History keeps
every version either way.

## Standards that go with this memory

List the skill workspaces (standards, playbooks) this memory is used with,
and link them from this workspace so agents can find both.
`;

/** What a new memory workspace is seeded with (D2). */
export const MEMORY_SCAFFOLD: readonly { path: string; content: string }[] = [
  { path: MEMORY_ENTRY_DOC, content: MEMORY_DOC },
  {
    path: `${MEMORY_DIR}/${MEMORY_TOPIC_README}`,
    content: "One folder per topic; each file inside is one remembered fact, note or decision.\n",
  },
  { path: `${MEMORY_DIR}/decisions/${MEMORY_TOPIC_README}`, content: topicReadmePlaceholder("decisions") },
  { path: `${MEMORY_DIR}/learnings/${MEMORY_TOPIC_README}`, content: topicReadmePlaceholder("learnings") },
];

// ---------------------------------------------------------------------------
// remember
// ---------------------------------------------------------------------------

/** The wire body of `remember` (contracts `RememberBody`), verbatim. */
export type RememberEntryInput = RememberBody;

export interface RememberEntryContext {
  /** The EFFECTIVE policy, `min(workspace, org ceiling)` — computed by the host. */
  policy: AgentMemoryPolicy;
  /** The attribution line, rendered by the host from the RESOLVED principal (`renderMemoryBy`). */
  by: string;
  principal: DocPrincipal;
  /** The per-op agent author fields, stamped on every save (the tripwire keys on `principalKind`). */
  authorFields?: { author: string; principalKind: "agent" | "user"; principalId: string };
  now: Date;
  /** The entry's UI deep link, when the host can build one. */
  uiUrlFor?: (path: string) => string;
}

/** The wire answer of `remember` (contracts `RememberResult`), verbatim. */
export type RememberEntryResult = RememberResult & {
  /** True when this call created the topic's placeholder README (a new topic). */
  readmeCreated: boolean;
};

function badRequest<T>(detail: string): DocResult<T> {
  return { ok: false, error: { code: "bad_request", detail } };
}

/**
 * `remember` (D3): create ONE entry file in a memory workspace.
 *
 * The CALLER (a host route or door) owns everything that needs identity or
 * workspace facts: it resolves `store` with `docOp: "memory_entry"` (so the
 * memory policy, not the save capability, admits the write), refuses a
 * workspace whose kind is not `memory` (`memory_workspace_required`),
 * computes the effective `policy`, and renders `by` from the resolved
 * principal — never from anything the caller of the tool sent. It also
 * composes `credentialScanDecorator` onto `store`: this function writes only
 * through `store.save`, so the tripwire sees every byte.
 *
 * The store must reach the whole `memory/<topic>/` folder: this reads the
 * topic README and probes candidate entry paths before it writes, so a
 * `memory_entry` resolve must NOT be pinned to a single document path (a
 * path-pinned store answers not_found to the probes and refuses the save).
 *
 * Order: policy → topic → title → text → size → path (same-day collisions
 * suffix `-2`, `-3`, …; a create that loses a race moves on to the next
 * suffix) → the entry save → the topic README (created with the placeholder
 * only when absent). The entry goes FIRST so a refused entry — the tripwire,
 * a failed save — leaves nothing behind (spec §8.3: "no file"); a README
 * that fails to create after a successful entry is reported in
 * `readmeCreated: false`, never as a failed remember.
 *
 * Known gap against spec D3 step 5 ("commits once"): a NEW topic costs two
 * saves — the entry, then the README placeholder — so two commits (and two
 * meter actions under a metering decorator).
 */
export async function rememberEntry(
  store: DocStore,
  input: RememberEntryInput,
  ctx: RememberEntryContext
): Promise<DocResult<RememberEntryResult>> {
  if (ctx.policy === "off") return { ok: false, error: { code: "memory_policy_off" } };

  const topic = slugMemoryTopic(input.topic);
  if (topic === "" || isReservedMemoryTopic(topic)) return badRequest("topic");
  const title = singleLine(input.title);
  if (title === "" || slugMemoryTitle(title) === "") return badRequest("title");
  const text = input.text.trim();
  if (text === "") return badRequest("text");
  if (isMemoryEntryTooLarge(text)) {
    return {
      ok: false,
      error: { code: "memory_entry_too_large", detail: `${memoryEntryBodyBytes(text)} bytes; the cap is ${MEMORY_ENTRY_MAX_BYTES}` },
    };
  }
  const given = input.description === undefined ? "" : singleLine(input.description);
  const description = given !== "" ? given : firstSentence(text);
  const author = ctx.authorFields ?? {};

  const proposed = ctx.policy === "propose";
  const content = renderMemoryEntry({
    title,
    description,
    topic,
    remembered: ctx.now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    by: ctx.by,
    ...(input.source !== undefined && singleLine(input.source) !== "" ? { source: input.source } : {}),
    body: text,
  });
  for (let suffix = 1; suffix <= MAX_SUFFIX; suffix += 1) {
    const path = memoryEntryPath({ topic, title, date: ctx.now, proposed, suffix });
    const existing = await store.read(path);
    if (existing.ok) continue;
    if (existing.error.code !== "not_found") return existing;
    const saved = await store.save(path, { content, baseVersionId: "", ...author }, ctx.principal);
    if (!saved.ok) {
      if (saved.error.code === "base_required") continue; // lost a same-path race
      return saved;
    }
    // The topic's curated summary: created empty the first time, never
    // rewritten — and only AFTER the entry landed, so a refusal above leaves
    // no README behind. A failure here is reported, not raised: the memory
    // itself is in.
    const readmePath = `${MEMORY_DIR}/${topic}/${MEMORY_TOPIC_README}`;
    const readme = await store.read(readmePath);
    let readmeCreated = false;
    let versionId = saved.value.versionId;
    if (!readme.ok && readme.error.code === "not_found") {
      const created = await store.save(
        readmePath,
        { content: topicReadmePlaceholder(topic), baseVersionId: "", ...author },
        ctx.principal
      );
      if (created.ok) {
        readmeCreated = true;
        versionId = created.value.versionId;
      }
    }
    return {
      ok: true,
      value: {
        path,
        versionId,
        status: proposed ? "proposed" : "added",
        readmeCreated,
        ...(ctx.uiUrlFor !== undefined ? { uiUrl: ctx.uiUrlFor(path) } : {}),
      },
    };
  }
  return badRequest(`more than ${MAX_SUFFIX} entries with this title today`);
}
