// ---------------------------------------------------------------------------
// `draftmesh ws export` / `draftmesh ws import` (#1407 Phase 2, spec D11:
// specs/workspace-export-import-design.md).
//
// Export is how a workspace leaves the service (ADR-040): one zip with every
// document and image at its own path, markers in the bytes, plus a manifest.
// These two verbs are plain HTTP over the hosted `/v1` routes, NOT MCP tools:
// a zip of up to 1 GiB does not belong on the tool list, so they bypass the
// tool-projecting verb runner (verbs.ts) and send the same bearer credential
// and agent label the hosted tool client sends.
//
//   GET  /v1/workspaces/{ws}/export?format=zip[&versionId=]  → the zip, plus
//        X-DM-Export-Version / -Files / -Omitted headers
//   POST /v1/workspaces/{ws}/import  (application/zip)       → { versionId, imported, skipped }
// ---------------------------------------------------------------------------

import { open, rename, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { connectRefused } from "./connect-refused.js";
import { requestUrl, workspaceProblem } from "./doc-path.js";
import { AGENT_IDENTITY_HEADER, encodeAgentHeaderValue } from "@draftmesh/mcp/identity";
import { positionals } from "./command.js";
import type { HostedTarget } from "./hosted-mode.js";
import { cliUserAgentHeader } from "./user-agent.js";
import { openWorkspaceArchive } from "@draftmesh/engine/export/workspace-archive";

export type WorkspaceArchiveVerb = "export" | "import";

/** The `ws` group's rows for these verbs, beside the registry-derived ones. */
export const WORKSPACE_ARCHIVE_HELP_ROWS: ReadonlyArray<{ command: WorkspaceArchiveVerb; summary: string }> = [
  { command: "export", summary: "Download a workspace as a zip (documents, images, comments in the files)." },
  { command: "import", summary: "Add the files of a workspace zip to a workspace as one new version." },
];

export const WORKSPACE_EXPORT_HELP = [
  "Usage: draftmesh ws export <workspaceId> --out <file.zip> [--version <versionId>] [--json]",
  "",
  "Download a workspace as one zip: every document and image at its own path, with its comments,",
  "suggestions and questions kept in the file bytes, plus .draftmesh/export.json describing the",
  "export (GET /v1/workspaces/{ws}/export?format=zip). The zip can be brought back with",
  "`draftmesh ws import`.",
  "",
  "Options:",
  "  --out <file.zip>     Where to write the zip (required; must end in .zip). An existing file is replaced.",
  "  --version <id>       Export the workspace as it was at this version (default: the current one).",
  "  --ws <workspaceId>   Name the workspace by flag instead of positionally.",
  "  --json               Print machine-readable output.",
  "  -h, --help           Print this help and exit without contacting DraftMesh.",
].join("\n");

export const WORKSPACE_IMPORT_HELP = [
  "Usage: draftmesh ws import <workspaceId> --from <file.zip> [--json]",
  "",
  "Add the files of a workspace zip to a workspace as ONE new version (POST",
  "/v1/workspaces/{ws}/import). The import is additive: files in the workspace but not in the zip",
  "are left alone, and a file at the same path is replaced by the zip's bytes, comments included.",
  "Entries the workspace cannot hold (an unsafe path, an unsupported type, an oversize file) are",
  "skipped and listed. Needs edit access to the workspace.",
  "",
  "Options:",
  "  --from <file.zip>    The zip to import (required; must end in .zip).",
  "  --ws <workspaceId>   Name the workspace by flag instead of positionally.",
  "  --json               Print machine-readable output.",
  "  -h, --help           Print this help and exit without contacting DraftMesh.",
].join("\n");

/**
 * How long these verbs wait (#1506). An archive of up to 1 GiB has no fixed
 * total deadline — a slow link that keeps moving is never cut off — so each
 * wait is bounded by what it is waiting FOR, matching the server's own bounds:
 *
 *   - `stallMs`: no bytes moving — the archive's upload read no further, or
 *     the download received nothing — for this long. The server tears an
 *     upload down after the same 30 s, and a stream it sends after the same.
 *   - `importAnswerMs`: the whole archive is sent; the server now stages and
 *     commits it. Up to the import's hour.
 *   - `exportFirstByteMs`: the export's answer begins. The server answers
 *     inside its own 30 s admission deadline, or refuses.
 */
export const WORKSPACE_ARCHIVE_LIMITS = {
  stallMs: 30_000,
  importAnswerMs: 60 * 60_000,
  exportFirstByteMs: 2 * 60_000,
} as const;

/** The archive is read from disk and sent this many bytes at a time. */
const UPLOAD_CHUNK_BYTES = 256 * 1024;

/** The archive verb `argv` names (`ws export …` / `ws import …`), else null. */
export function workspaceArchiveVerb(argv: readonly string[]): WorkspaceArchiveVerb | null {
  const words = positionals(argv);
  if (words[0] !== "ws") return null;
  return words[1] === "export" || words[1] === "import" ? words[1] : null;
}

export function workspaceArchiveHelp(verb: WorkspaceArchiveVerb): string {
  return verb === "export" ? WORKSPACE_EXPORT_HELP : WORKSPACE_IMPORT_HELP;
}

export interface WorkspaceArchiveInvocation {
  verb: WorkspaceArchiveVerb;
  workspaceId: string;
  /** `--out` for export, `--from` for import. */
  file: string;
  versionId: string | null;
  json: boolean;
}

export type ParseWorkspaceArchiveResult =
  | { ok: true; value: WorkspaceArchiveInvocation }
  | { ok: false; message: string };

/** Flags these verbs read a value from; `--agent` is read by resolveCliAgentName. */
const VALUE_FLAGS = new Set(["--out", "--from", "--version", "--ws", "--agent"]);

/**
 * Parse `ws export|import …`. Every refusal is a usage error (exit 2) that
 * names the verb's usage line; nothing here touches the network.
 */
export function parseWorkspaceArchiveArgs(argv: readonly string[]): ParseWorkspaceArchiveResult {
  const verb = workspaceArchiveVerb(argv);
  if (verb === null) return { ok: false, message: "draftmesh: expected `ws export` or `ws import`." };
  const usage = workspaceArchiveHelp(verb).split("\n")[0]!;
  const refuse = (why: string): ParseWorkspaceArchiveResult => ({ ok: false, message: `draftmesh ws ${verb}: ${why}\n${usage}` });
  const values = new Map<string, string>();
  const rest: string[] = [];
  let json = false;
  let skippedGroup = false;
  let skippedVerb = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (flag === "--json" && eq === -1) {
        json = true;
        continue;
      }
      if (!VALUE_FLAGS.has(flag)) return refuse(`unknown option '${flag}'.`);
      const value = eq === -1 ? argv[index + 1] : arg.slice(eq + 1);
      if (eq === -1) index += 1;
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("-"))) return refuse(`${flag} needs a value.`);
      if (values.has(flag)) return refuse(`${flag} was given twice.`);
      values.set(flag, value);
      continue;
    }
    if (!skippedGroup && arg === "ws") {
      skippedGroup = true;
      continue;
    }
    if (skippedGroup && !skippedVerb && arg === verb) {
      skippedVerb = true;
      continue;
    }
    rest.push(arg);
  }
  if (rest.length > 1) return refuse(`unexpected argument '${rest[1]}'.`);
  const positional = rest[0];
  const flagged = values.get("--ws");
  if (positional !== undefined && flagged !== undefined && positional !== flagged) {
    return refuse("name the workspace once, positionally or with --ws.");
  }
  const workspaceId = positional ?? flagged;
  if (workspaceId === undefined || workspaceId.trim() === "") return refuse("name the workspace to " + verb + ".");
  // #1648 review: `..` would be resolved out of `/v1/workspaces/` (doc-path.ts).
  const wsProblem = workspaceProblem(workspaceId);
  if (wsProblem !== null) return refuse(wsProblem);

  const fileFlag = verb === "export" ? "--out" : "--from";
  const otherFlag = verb === "export" ? "--from" : "--out";
  if (values.has(otherFlag)) return refuse(`${otherFlag} is not an option of ws ${verb}; use ${fileFlag}.`);
  if (verb === "import" && values.has("--version")) return refuse("--version is not an option of ws import.");
  const file = values.get(fileFlag);
  if (file === undefined) return refuse(`${fileFlag} <file.zip> is required.`);
  if (!file.toLowerCase().endsWith(".zip")) return refuse(`${fileFlag} must name a .zip file.`);
  return { ok: true, value: { verb, workspaceId, file, versionId: values.get("--version") ?? null, json } };
}

/**
 * The archive is streamed: `--from` is read from disk as it is sent, and the
 * export is written beside `--out` as it arrives and renamed into place only
 * once it is whole, so a failed export leaves no file at `--out`.
 */
export interface WorkspaceArchiveSeams {
  target: HostedTarget;
  fetch: FetchLike;
  agentName: string;
  log(message: string): void;
  warn(message: string): void;
  /** For a 401: what to check (hosted-client's unauthorizedHint). */
  unauthorizedHint?(target: HostedTarget): string;
  /** Test seam: `WORKSPACE_ARCHIVE_LIMITS` field by field. */
  limits?: { stallMs?: number; importAnswerMs?: number; exportFirstByteMs?: number };
}

interface ImportAnswer {
  versionId: string;
  imported: string[];
  skipped: Array<{ path: string; reason: string; detail?: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The error envelope's message (plus a string detail), else the HTTP status. */
async function refusalText(response: Response, seams: WorkspaceArchiveSeams): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  let text = `HTTP ${response.status}`;
  if (isRecord(body) && typeof body["message"] === "string" && body["message"] !== "") {
    text = body["message"];
    if (typeof body["detail"] === "string" && body["detail"] !== "") text += ` (${body["detail"]})`;
  }
  if (response.status === 401 && seams.unauthorizedHint !== undefined) text += ` ${seams.unauthorizedHint(seams.target)}`;
  return text;
}

function causeText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null;
  const own = error instanceof Error ? error.message : String(error);
  return cause !== null && cause !== own ? `${own} (${cause})` : own;
}

/** "30 s", "2 min", "60 min". */
function waitText(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

/**
 * One request's timer, re-armed as it moves from wait to wait: when the
 * current wait passes, the signal aborts and `why` says which wait it was.
 */
function watchdog<Why extends string>() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let why: Why | null = null;
  return {
    signal: controller.signal,
    why: (): Why | null => why,
    arm(ms: number, reason: Why): void {
      clearTimeout(timer);
      if (controller.signal.aborted) return;
      timer = setTimeout(() => {
        why = reason;
        controller.abort(new Error(`no progress: ${reason}`));
      }, ms);
    },
    stop(): void {
      clearTimeout(timer);
    },
    /** End the request on purpose: its answer is in hand. */
    cancel(): void {
      clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort(new Error("answered"));
    },
  };
}

/** Write all of `data` at the handle's current end. */
async function writeAll(handle: FileHandle, data: Uint8Array): Promise<void> {
  let at = 0;
  while (at < data.byteLength) {
    const { bytesWritten } = await handle.write(data, at, data.byteLength - at);
    at += bytesWritten;
  }
}

/** How many not-importable files the plain output names before it counts the rest. */
const NOT_IMPORTABLE_SHOWN = 5;

/**
 * The files the export's own manifest marks as ones an import would refuse
 * (issue #1517), read back from the finished zip: the directory and the
 * manifest entry only, never a file's bytes. A zip with no manifest, or one
 * this cannot read, reports none: the download itself already succeeded.
 */
async function readNotImportable(file: string): Promise<{ path: string; reason: string }[]> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(file, "r");
    const opened = handle;
    const { size } = await opened.stat();
    const archive = await openWorkspaceArchive(
      {
        size,
        read: async (position, length) => {
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await opened.read(buffer, 0, length, position);
          return buffer.subarray(0, bytesRead);
        },
      },
      // Nothing is inflated here but the manifest, which has its own ceiling.
      { maxEntryBytes: () => Number.MAX_SAFE_INTEGER, maxTotalBytes: Number.MAX_SAFE_INTEGER }
    );
    if (!archive.ok || archive.value.manifest === null) return [];
    // Advisory data from a file: only a string reason counts as a mark.
    return archive.value.manifest.files.flatMap((f) =>
      typeof f.notImportable === "string" ? [{ path: f.path, reason: f.notImportable }] : []
    );
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Run a parsed `ws export` / `ws import`. Exit 0 on success, 1 on a refused
 * or failed request, 2 on a usage error (including an unreadable --from).
 */
export async function runWorkspaceArchive(argv: readonly string[], seams: WorkspaceArchiveSeams): Promise<{ exitCode: 0 | 1 | 2 }> {
  const helpVerb = workspaceArchiveVerb(argv);
  if (helpVerb !== null && argv.some((arg) => arg === "--help" || arg === "-h")) {
    seams.log(workspaceArchiveHelp(helpVerb));
    return { exitCode: 0 };
  }
  const parsed = parseWorkspaceArchiveArgs(argv);
  if (!parsed.ok) {
    seams.warn(parsed.message);
    return { exitCode: 2 };
  }
  const { verb, workspaceId, file, versionId, json } = parsed.value;
  const { target } = seams;
  const headers: Record<string, string> = {
    ...cliUserAgentHeader(),
    [AGENT_IDENTITY_HEADER]: encodeAgentHeaderValue(seams.agentName),
    ...(target.token === null ? {} : { Authorization: `Bearer ${target.token}` }),
  };
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const stallMs = seams.limits?.stallMs ?? WORKSPACE_ARCHIVE_LIMITS.stallMs;
  const importAnswerMs = seams.limits?.importAnswerMs ?? WORKSPACE_ARCHIVE_LIMITS.importAnswerMs;
  const exportFirstByteMs = seams.limits?.exportFirstByteMs ?? WORKSPACE_ARCHIVE_LIMITS.exportFirstByteMs;

  if (verb === "export") {
    const url = requestUrl(`${base}/export`, target.origin);
    url.searchParams.set("format", "zip");
    if (versionId !== null) url.searchParams.set("versionId", versionId);
    const dog = watchdog<"first_byte" | "stalled">();
    dog.arm(exportFirstByteMs, "first_byte");
    let response: Response;
    try {
      response = await seams.fetch(url, {
        method: "GET",
        headers: { ...headers, Accept: "application/zip, application/json" },
        redirect: "error",
        signal: dog.signal,
      });
    } catch (error: unknown) {
      dog.stop();
      seams.warn(
        dog.why() === "first_byte"
          ? `Could not export from DraftMesh at ${target.origin}: no answer within ${waitText(exportFirstByteMs)}.`
          : `Could not export from DraftMesh at ${target.origin}: ${causeText(error)}`
      );
      return { exitCode: 1 };
    }
    if (!response.ok) {
      dog.arm(stallMs, "stalled");
      const text = await refusalText(response, seams);
      dog.stop();
      seams.warn(`draftmesh ws export: ${text}`);
      return { exitCode: 1 };
    }
    // Written beside --out as it arrives, renamed into place once whole: a
    // download that fails part-way leaves no file at --out.
    const partial = `${file}.part`;
    let bytes = 0;
    let handle: FileHandle | null = null;
    let writeError: unknown = null;
    try {
      try {
        handle = await open(partial, "w");
      } catch (error: unknown) {
        writeError = error;
        throw error;
      }
      dog.arm(stallMs, "stalled");
      if (response.body !== null) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          dog.arm(stallMs, "stalled");
          try {
            await writeAll(handle, value);
          } catch (error: unknown) {
            writeError = error;
            await reader.cancel().catch(() => {});
            throw error;
          }
          bytes += value.byteLength;
        }
      }
      dog.stop();
      try {
        await handle.close();
        handle = null;
        await rename(partial, file);
      } catch (error: unknown) {
        writeError = error;
        throw error;
      }
    } catch (error: unknown) {
      dog.stop();
      await handle?.close().catch(() => {});
      await rm(partial, { force: true }).catch(() => {});
      if (writeError !== null) {
        seams.warn(`draftmesh ws export: could not write ${file}: ${causeText(writeError)}`);
      } else if (dog.why() === "stalled") {
        seams.warn(`Could not export from DraftMesh at ${target.origin}: the download stalled (nothing received for ${waitText(stallMs)}).`);
      } else {
        seams.warn(`Could not export from DraftMesh at ${target.origin}: ${causeText(error)}`);
      }
      return { exitCode: 1 };
    }
    const notImportable = await readNotImportable(file);
    const version = response.headers.get("x-dm-export-version") ?? "";
    const files = Number(response.headers.get("x-dm-export-files") ?? "NaN");
    const omitted = Number(response.headers.get("x-dm-export-omitted") ?? "0");
    if (json) {
      seams.log(JSON.stringify({
        workspaceId,
        file,
        bytes,
        versionId: version,
        files: Number.isFinite(files) ? files : null,
        omitted: Number.isFinite(omitted) ? omitted : null,
        ...(notImportable.length > 0 ? { notImportable } : {}),
      }));
    } else {
      seams.log(`Exported workspace ${workspaceId} to ${file} (${bytes} bytes).`);
      seams.log(`Version: ${version === "" ? "(not reported)" : version}`);
      seams.log(`Files: ${Number.isFinite(files) ? files : "(not reported)"}`);
      seams.log(`Omitted: ${Number.isFinite(omitted) ? omitted : "(not reported)"}`);
      if (notImportable.length > 0) {
        // #1517: in the zip, but `ws import` would skip them. Said here so it
        // is known before anyone relies on the zip as the only copy.
        seams.log(
          `Not importable: ${notImportable.length} (in the zip, but \`draftmesh ws import\` will skip ${notImportable.length === 1 ? "it" : "them"}; ` +
            `listed with a reason in .draftmesh/export.json)`
        );
        for (const row of notImportable.slice(0, NOT_IMPORTABLE_SHOWN)) seams.log(`  ${row.path} (${row.reason})`);
        if (notImportable.length > NOT_IMPORTABLE_SHOWN) seams.log(`  … and ${notImportable.length - NOT_IMPORTABLE_SHOWN} more`);
      }
    }
    return { exitCode: 0 };
  }

  // The archive is read from disk as it is sent, never held whole. Its size
  // is declared, so the server can refuse an oversize archive, or one it has
  // no room for, on the header alone.
  let source: FileHandle;
  let size: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a regular file");
    size = info.size;
    source = await open(file, "r");
  } catch (error: unknown) {
    seams.warn(`draftmesh ws import: could not read ${file}: ${causeText(error)}\n${WORKSPACE_IMPORT_HELP.split("\n")[0]}`);
    return { exitCode: 2 };
  }
  const dog = watchdog<"stalled" | "answer">();
  let sent = 0;
  /** Every byte has been handed to the request: only now can the import land. */
  let uploaded = false;
  let finished = false;
  let readError: unknown = null;
  const body = new ReadableStream<Uint8Array>(
    {
      // Pulled only when the request wants more, so a chunk read is upload
      // progress: a server that stops reading stops the pulls.
      async pull(controller) {
        if (finished || sent >= size) {
          controller.close();
          return;
        }
        const chunk = Buffer.alloc(Math.min(UPLOAD_CHUNK_BYTES, size - sent));
        let bytesRead: number;
        try {
          ({ bytesRead } = await source.read(chunk, 0, chunk.byteLength, sent));
          if (bytesRead === 0) throw new Error(`${file} became shorter while it was being sent`);
        } catch (error: unknown) {
          readError = error;
          controller.error(error);
          return;
        }
        sent += bytesRead;
        if (sent >= size) {
          uploaded = true;
          // The server now stages and commits the archive.
          dog.arm(importAnswerMs, "answer");
        } else {
          dog.arm(stallMs, "stalled");
        }
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, bytesRead));
      },
    },
    { highWaterMark: 0 }
  );
  if (size === 0) dog.arm(importAnswerMs, "answer");
  else dog.arm(stallMs, "stalled");
  let answer: unknown = null;
  try {
    let response: Response;
    try {
      response = await seams.fetch(requestUrl(`${base}/import`, target.origin), {
        method: "POST",
        headers: {
          ...headers,
          Accept: "application/json",
          "Content-Type": "application/zip",
          "Content-Length": String(size),
        },
        body: (size === 0 ? new Uint8Array(0) : body) as unknown as BodyInit,
        // A streamed body is sent while the answer may already be arriving.
        duplex: "half",
        // Never replay a whole workspace's bytes to another host.
        redirect: "error",
        signal: dog.signal,
      } as RequestInit);
    } catch (error: unknown) {
      dog.stop();
      if (readError !== null) {
        seams.warn(`draftmesh ws import: could not read ${file} while sending it: ${causeText(readError)}. Nothing was imported.`);
      } else if (!uploaded) {
        // The server imports nothing until it has the whole archive: a request
        // that ended before the last byte left cannot have landed.
        seams.warn(
          sent === 0 && connectRefused(error)
            ? `Could not import to DraftMesh at ${target.origin}: ${causeText(error)}`
            : `draftmesh ws import: ${
                dog.why() === "stalled"
                  ? `the upload to ${target.origin} stalled (nothing sent for ${waitText(stallMs)}).`
                  : `the connection to ${target.origin} failed during the upload (${causeText(error)}).`
              } Nothing was imported.`
        );
      } else {
        // A body lost after it left may already have landed: never invite a
        // blind retry.
        seams.warn(
          `draftmesh ws import: ${
            dog.why() === "answer"
              ? `no answer from ${target.origin} within ${waitText(importAnswerMs)} of the archive being sent.`
              : `the connection to ${target.origin} failed after the archive was sent (${causeText(error)}).`
          } The import may or may not have landed: check the workspace's history before importing again.`
        );
      }
      return { exitCode: 1 };
    }
    if (!response.ok) {
      // A refusal can come while the archive is still being sent; the rest is
      // never read.
      finished = true;
      dog.arm(stallMs, "stalled");
      const text = await refusalText(response, seams);
      // Stop sending: the answer is in, and the server reads no more of it.
      dog.cancel();
      seams.warn(`draftmesh ws import: ${text}`);
      return { exitCode: 1 };
    }
    dog.arm(importAnswerMs, "answer");
    answer = await response.json().catch(() => null);
  } finally {
    finished = true;
    dog.stop();
    await source.close().catch(() => {});
  }
  if (!isRecord(answer) || typeof answer["versionId"] !== "string" || !Array.isArray(answer["imported"])) {
    seams.warn(
      "draftmesh ws import: DraftMesh accepted the import but its answer could not be read. " +
        "Check the workspace's history before importing again."
    );
    return { exitCode: 1 };
  }
  const result: ImportAnswer = {
    versionId: answer["versionId"],
    imported: (answer["imported"] as unknown[]).filter((p): p is string => typeof p === "string"),
    skipped: Array.isArray(answer["skipped"])
      ? (answer["skipped"] as unknown[]).flatMap((row) =>
          isRecord(row) && typeof row["path"] === "string" && typeof row["reason"] === "string"
            ? [{ path: row["path"], reason: row["reason"], ...(typeof row["detail"] === "string" ? { detail: row["detail"] } : {}) }]
            : []
        )
      : [],
  };
  if (json) {
    seams.log(JSON.stringify({ workspaceId, file, ...result }));
    return { exitCode: 0 };
  }
  seams.log(`Imported ${result.imported.length} file(s) from ${file} into workspace ${workspaceId}.`);
  seams.log(`Version: ${result.versionId}`);
  if (result.skipped.length > 0) {
    seams.log(`Skipped ${result.skipped.length}:`);
    for (const row of result.skipped) {
      seams.log(`  ${row.path}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`);
    }
  }
  return { exitCode: 0 };
}
