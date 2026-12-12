// ---------------------------------------------------------------------------
// Reading the diagnostic ring (OBS-003).
//
// The write half (diagnostic-log.ts) is deliberately dumb: append a line, roll
// a file at 8MB, unlink the oldest. Everything awkward about reading it lives
// here, and all of it comes from one fact — the writer is still appending
// while this runs:
//
//   - NEWEST-FIRST across files: file index descending, and within a file, line
//     order descending. That is the order a human debugging an incident reads
//     in, and it is why the cursor has to name (file, line) rather than an
//     offset into a conceptual stream that grows at the wrong end.
//   - ONE FILE AT A TIME. The ring is 32MB worst case; concatenating it into a
//     single string to sort would cost more memory than the daemon's whole
//     document budget for a route that exists to answer while things are bad.
//   - A line that does not parse is SKIPPED, never an error. A crash can leave
//     one truncated line, and a hand-edited state file must not 500 the route.
//   - A cursor into a file the writer has since PRUNED is answered from the
//     oldest data still retained, with `truncated: true`. Never a 404 and never
//     a 500: the caller asked for what came next, and what came next is gone.
//   - But an I/O failure that is NOT the rotation race (EACCES, EMFILE, ENOSPC)
//     THROWS. The sink's never-fail discipline is for the write path, where a
//     failing sink must not fail a request; nothing depends on this one, and a
//     dead disk answering "200, no records" is the worst lie this surface can
//     tell. See DiagnosticLogUnreadableError.
//
// The reader holds no state and no handles between calls — it is constructed
// once and re-reads the directory on every `read`, because the set of files IS
// the thing that changes underneath it.
//
// COST, measured on a full 32MB ring (4 files, ~152k records): an unfiltered
// first page is ~4ms; the pathological case — a hosted-door tenant with 5
// matching records among 152k, so every line is examined — is ~126ms total and
// +3MB RSS, and it `await`s between files, so the longest uninterrupted block
// is roughly a quarter of that. Bounded by the ring cap by construction, which
// is why there is no scan limit: a short page would complicate the cursor
// contract to save an eighth of a second in the worst case that exists.
// ---------------------------------------------------------------------------

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DIAGNOSTICS_MAX_LIMIT,
  type DiagnosticRecordsPage,
} from "@draftmesh/contracts";

const FILE_PREFIX = "diagnostics-";
const FILE_SUFFIX = ".jsonl";

export interface DiagnosticLogReaderOptions {
  /** The same directory the sink writes to — `<stateDir>/logs`. */
  dir: string;
}

export interface DiagnosticReadFilter {
  /** ISO-8601; records whose `ts` is <= this are excluded. */
  since?: string;
  /** Record kinds to keep; absent or empty means every kind. */
  kinds?: readonly string[];
  /**
   * Hosted-door tenant scoping (OBS-003 tenancy NFR). When set, ONLY records
   * carrying exactly this `tenant_id` are returned — a record with no tenant
   * (every local-daemon record, and every cloud record written outside a
   * tenant's request) is excluded rather than shared.
   *
   * Applied HERE rather than by the caller over a returned page: filtering
   * after the fact would hand a sparse tenant short pages and a cursor walk
   * that looks exhausted while records remain.
   */
  tenantId?: string;
  /**
   * Issue #1080: principal scoping, applied like `tenantId` and alongside it.
   * When set, ONLY records whose `principal_id` is one of these ids are
   * returned — a record with no principal is excluded. An empty list matches
   * nothing (fail closed), never everything.
   */
  principalIds?: readonly string[];
  /** Clamped to DIAGNOSTICS_MAX_LIMIT. */
  limit: number;
  /** Opaque, from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface DiagnosticLogReader {
  read(filter: DiagnosticReadFilter): Promise<DiagnosticRecordsPage>;
}

/** Sentinel a malformed cursor produces, so the route can answer 400. */
export class InvalidDiagnosticCursorError extends Error {
  constructor() {
    super("invalid cursor");
    this.name = "InvalidDiagnosticCursorError";
  }
}

/**
 * A filter value the CALLER supplied is not usable — 400/bad_request on every
 * door, exactly like an invalid cursor.
 *
 * `since` is validated here rather than only in the HTTP query parser because
 * there are two doors and the comparison against `ts` is lexicographic: an
 * unnormalized "2026-07-31T00:00:00+02:00" or an outright garbage string
 * silently misfilters instead of failing. The reader is the one authority both
 * doors pass through, so it is where the check has to be.
 */
export class InvalidDiagnosticFilterError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = "InvalidDiagnosticFilterError";
  }
}

/**
 * The ring could not be read for a reason that is NOT the rotation race:
 * EACCES, EMFILE, ENOSPC, a corrupt mount. Thrown rather than swallowed
 * because the alternative answer — an empty page with `truncated: false` — is
 * indistinguishable from "the daemon logged nothing", which is the single most
 * misleading thing a diagnostics surface can say. Nothing on the READ path
 * needs the sink's never-fail discipline: no request depends on it.
 */
export class DiagnosticLogUnreadableError extends Error {
  constructor(readonly cause: unknown) {
    super("diagnostic log unreadable");
    this.name = "DiagnosticLogUnreadableError";
  }
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

/** One file's contents, or the fact that it was pruned out from under the walk. */
type FileRead = { vanished: true } | { vanished: false; lines: string[] };

/**
 * A position in the newest-first walk: "the next record to consider is line
 * `line` of file `file`", where `line` indexes the file's lines from the START
 * and the walk moves DOWNWARD through them.
 */
interface Position {
  file: number;
  line: number;
}

function fileIndexOf(name: string): number | null {
  if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) return null;
  const middle = name.slice(FILE_PREFIX.length, name.length - FILE_SUFFIX.length);
  if (!/^\d+$/.test(middle)) return null;
  return Number(middle);
}

function encodeCursor(pos: Position): string {
  return Buffer.from(`${pos.file}:${pos.line}`, "utf8").toString("base64url");
}

function decodeCursor(raw: string): Position {
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    throw new InvalidDiagnosticCursorError();
  }
  // Both components are non-negative BY CONSTRUCTION — `encodeCursor` is only
  // ever called with a loop index that has already passed `line >= 0`. A
  // negative line is therefore fabricated, and accepting one would make the
  // walk's `for (line = from; line >= 0; …)` skip a whole file in silence.
  const match = /^(\d+):(\d+)$/.exec(decoded);
  if (match === null) throw new InvalidDiagnosticCursorError();
  return { file: Number(match[1]), line: Number(match[2]) };
}

/**
 * `ts` is stamped by the sink on every record, so a record without a usable one
 * was hand-written. It is kept (skipping is for lines that do not PARSE), and a
 * `since` filter simply cannot match it.
 */
function recordTs(record: Record<string, unknown>): string | null {
  const ts = record["ts"];
  return typeof ts === "string" ? ts : null;
}

export function createDiagnosticLogReader(
  opts: DiagnosticLogReaderOptions
): DiagnosticLogReader {
  /**
   * Existing ring indices, ascending. An ABSENT dir is an empty ring — a fresh
   * daemon that has not appended yet. An unreadable one (EACCES on the state
   * dir, EMFILE) is a fault and throws: reporting it as an empty ring would
   * describe a broken disk as a quiet daemon.
   */
  async function ringIndices(): Promise<number[]> {
    const entries = await readdir(opts.dir).catch((err: unknown) => {
      if (errnoCode(err) === "ENOENT") return [] as string[];
      throw new DiagnosticLogUnreadableError(err);
    });
    return entries
      .map(fileIndexOf)
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b);
  }

  /**
   * One file's lines. A trailing newline yields a trailing empty element, which
   * is dropped so a line index always names a real line.
   *
   * ENOENT is the rotation race — `readdir` listed the file and the writer
   * unlinked it before this read — and is reported as `vanished` rather than as
   * an empty file, because the two are different answers: an empty file holds
   * no records, a vanished one held records that are now LOST and the page has
   * to say `truncated: true`. Every other errno is a fault and throws.
   */
  async function readLines(index: number): Promise<FileRead> {
    let raw: string;
    try {
      raw = await readFile(join(opts.dir, `${FILE_PREFIX}${index}${FILE_SUFFIX}`), "utf8");
    } catch (err) {
      if (errnoCode(err) === "ENOENT") return { vanished: true };
      throw new DiagnosticLogUnreadableError(err);
    }
    if (raw === "") return { vanished: false, lines: [] };
    const lines = raw.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return { vanished: false, lines };
  }

  return {
    async read(filter: DiagnosticReadFilter): Promise<DiagnosticRecordsPage> {
      const limit = Math.max(1, Math.min(filter.limit, DIAGNOSTICS_MAX_LIMIT));
      // Validated AND normalized here so both doors converge: `ts` is compared
      // lexicographically, so an offset-bearing instant ("…T00:00:00+02:00")
      // sorts against a Z-stamped `ts` as if it were two hours later than it
      // is, and a garbage string silently matches nothing. The HTTP parser
      // normalizes too — it produces a better `detail` — but this is the
      // backstop the MCP door had none of.
      let since: string | undefined;
      if (filter.since !== undefined) {
        const parsed = Date.parse(filter.since);
        if (filter.since === "" || Number.isNaN(parsed)) {
          throw new InvalidDiagnosticFilterError('"since" must be an ISO-8601 instant');
        }
        since = new Date(parsed).toISOString();
      }
      const kinds =
        filter.kinds !== undefined && filter.kinds.length > 0
          ? new Set<string>(filter.kinds)
          : null;
      const principals =
        filter.principalIds !== undefined ? new Set<string>(filter.principalIds) : null;

      // Decoded before the ring is listed, so a malformed cursor is a 400 even
      // against a ring that does not exist yet — input validity must not hinge
      // on whether the sink has flushed its first record.
      const decoded = filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;

      const indices = await ringIndices();
      if (indices.length === 0) {
        // No ring yet (fresh daemon) — 200 empty, per the story's Empty edge
        // case. A cursor pointing into a ring that no longer exists AT ALL is
        // the degenerate rotation race and reports the same gap.
        return {
          records: [],
          nextCursor: null,
          truncated: filter.cursor !== undefined,
        };
      }

      const newest = indices[indices.length - 1] as number;
      const oldest = indices[0] as number;

      let truncated = false;
      let start: Position;
      if (decoded === undefined) {
        start = { file: newest, line: Number.POSITIVE_INFINITY };
      } else {
        const cursor = decoded;
        if (cursor.file < oldest) {
          // The file the caller was walking has been pruned. Resume at the
          // oldest data still retained — the newest line of the oldest file —
          // and SAY that a hole is there.
          start = { file: oldest, line: Number.POSITIVE_INFINITY };
          truncated = true;
        } else if (cursor.file > newest) {
          // Cannot happen against a ring this reader just listed (files are
          // never renumbered downward), but a fabricated cursor can say it.
          // Treat it as "start from the top" rather than erroring: the cursor
          // is opaque, so its VALUES are not a contract a caller can violate.
          start = { file: newest, line: Number.POSITIVE_INFINITY };
        } else {
          start = cursor;
        }
      }

      const records: unknown[] = [];
      let nextCursor: string | null = null;

      // Descend the ring one file at a time. `descending` is the list of file
      // indices at or below the starting file, newest first.
      const descending = indices.filter((i) => i <= start.file).sort((a, b) => b - a);

      outer: for (const index of descending) {
        const file = await readLines(index);
        if (file.vanished) {
          // `readdir` listed it and the writer pruned it before we got here.
          // Whatever it held is gone, so the page has a hole — the same thing
          // `truncated` reports for a cursor into an already-pruned file.
          truncated = true;
          continue;
        }
        const lines = file.lines;
        // Within the starting file, resume at the cursor's line; every later
        // (older) file is walked from its last line.
        const from = index === start.file ? Math.min(start.line, lines.length - 1) : lines.length - 1;

        for (let line = from; line >= 0; line -= 1) {
          if (records.length === limit) {
            nextCursor = encodeCursor({ file: index, line });
            break outer;
          }

          const raw = lines[line] as string;
          if (raw.trim() === "") continue;

          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            // A truncated crash line or a hand edit. Skipped in silence —
            // reporting it would put unvalidated bytes in the answer.
            continue;
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const record = parsed as Record<string, unknown>;

          if (kinds !== null && !kinds.has(String(record["kind"]))) continue;
          if (filter.tenantId !== undefined && record["tenant_id"] !== filter.tenantId) continue;
          if (principals !== null) {
            const principalId = record["principal_id"];
            if (typeof principalId !== "string" || !principals.has(principalId)) continue;
          }
          if (since !== undefined) {
            const ts = recordTs(record);
            if (ts === null || ts <= since) continue;
          }

          records.push(record);
        }
      }

      // The limit check above fires on the NEXT iteration, so a page that ended
      // exactly on the ring's last line leaves nextCursor null — which is the
      // contract: null means exhausted, and it is only ever set when a real
      // unread position remains.
      return { records, nextCursor, truncated };
    },
  };
}
