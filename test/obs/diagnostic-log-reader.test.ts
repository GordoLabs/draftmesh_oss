/**
 * Reading the diagnostic ring (OBS-003).
 *
 * Every case here is about the fact that the writer is still running: the
 * newest-first order across a ring whose newest file is being appended to, a
 * corrupt line left by a crash, a cursor into a file the writer has since
 * pruned. None of those may produce an error — the route exists to answer when
 * things are already going wrong.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDiagnosticLogReader,
  DiagnosticLogUnreadableError,
  InvalidDiagnosticCursorError,
  InvalidDiagnosticFilterError,
} from "@draftmesh/platform/obs/diagnostic-log-reader";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dm-logs-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** `n` records in file `file`, timestamped in ascending order from `startMs`. */
function seed(
  file: number,
  records: Array<Record<string, unknown>>,
  opts: { startMs?: number } = {}
): void {
  const start = opts.startMs ?? Date.parse("2026-07-31T12:00:00.000Z");
  const lines = records.map((record, index) =>
    JSON.stringify({ v: 1, ts: new Date(start + index * 1000).toISOString(), ...record })
  );
  writeFileSync(join(dir, `diagnostics-${file}.jsonl`), lines.join("\n") + "\n");
}

function ids(page: { records: unknown[] }): unknown[] {
  return page.records.map((r) => (r as Record<string, unknown>)["id"]);
}

describe("createDiagnosticLogReader — ordering and paging", () => {
  it("returns records newest-first within a file", async () => {
    seed(1, [
      { kind: "request", id: "a" },
      { kind: "request", id: "b" },
      { kind: "request", id: "c" },
    ]);
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });

    expect(ids(page)).toEqual(["c", "b", "a"]);
    expect(page.nextCursor).toBeNull();
    expect(page.truncated).toBe(false);
  });

  it("walks files newest-index first, then lines within each", async () => {
    seed(1, [{ kind: "request", id: "old-1" }, { kind: "request", id: "old-2" }]);
    seed(2, [{ kind: "request", id: "new-1" }, { kind: "request", id: "new-2" }]);

    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });

    expect(ids(page)).toEqual(["new-2", "new-1", "old-2", "old-1"]);
  });

  it("pages the full ring with the cursor, in order and without repeats", async () => {
    seed(1, Array.from({ length: 5 }, (_, i) => ({ kind: "request", id: `a${i}` })));
    seed(2, Array.from({ length: 5 }, (_, i) => ({ kind: "request", id: `b${i}` })));
    const reader = createDiagnosticLogReader({ dir });

    const seen: unknown[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await reader.read({ limit: 3, ...(cursor !== undefined ? { cursor } : {}) });
      seen.push(...ids(page));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor !== undefined);

    expect(seen).toEqual(["b4", "b3", "b2", "b1", "b0", "a4", "a3", "a2", "a1", "a0"]);
    expect(new Set(seen).size).toBe(10);
  });

  it("clamps limit at 500", async () => {
    seed(1, Array.from({ length: 501 }, (_, i) => ({ kind: "request", id: i })));
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10_000 });
    expect(page.records).toHaveLength(500);
    expect(page.nextCursor).not.toBeNull();
  });
});

describe("createDiagnosticLogReader — filters", () => {
  it("keeps only the named kinds", async () => {
    seed(1, [
      { kind: "request", id: "r" },
      { kind: "error", id: "e" },
      { kind: "client", id: "c" },
    ]);
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10, kinds: ["error", "client"] });
    expect(ids(page)).toEqual(["c", "e"]);
  });

  it("excludes records at or before `since`, and answers empty for a future one", async () => {
    const start = Date.parse("2026-07-31T12:00:00.000Z");
    seed(
      1,
      [
        { kind: "request", id: "first" },
        { kind: "request", id: "second" },
        { kind: "request", id: "third" },
      ],
      { startMs: start }
    );
    const reader = createDiagnosticLogReader({ dir });

    const after = await reader.read({
      limit: 10,
      since: new Date(start).toISOString(),
    });
    expect(ids(after)).toEqual(["third", "second"]);

    const future = await reader.read({ limit: 10, since: "2099-01-01T00:00:00.000Z" });
    expect(future.records).toEqual([]);
    expect(future.nextCursor).toBeNull();
  });

  it("scopes to one tenant, excluding untenanted records rather than sharing them", async () => {
    seed(1, [
      { kind: "request", id: "a", tenant_id: "org_a" },
      { kind: "request", id: "b", tenant_id: "org_b" },
      { kind: "health", id: "sample" },
      { kind: "request", id: "a2", tenant_id: "org_a" },
    ]);
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10, tenantId: "org_a" });
    expect(ids(page)).toEqual(["a2", "a"]);
  });

  it("fills a full page for a sparse tenant rather than returning what fits the window", async () => {
    // Nine records of another tenant's traffic between each of this tenant's:
    // a post-filter over a page would hand back one record and a cursor.
    const records: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 5; i += 1) {
      records.push({ kind: "request", id: `mine-${i}`, tenant_id: "org_a" });
      for (let j = 0; j < 9; j += 1) {
        records.push({ kind: "request", id: `theirs-${i}-${j}`, tenant_id: "org_b" });
      }
    }
    seed(1, records);

    const page = await createDiagnosticLogReader({ dir }).read({ limit: 5, tenantId: "org_a" });
    expect(ids(page)).toEqual(["mine-4", "mine-3", "mine-2", "mine-1", "mine-0"]);
  });
});

describe("createDiagnosticLogReader — defensive reads", () => {
  it("skips an unparseable line and still answers 200-shaped", async () => {
    seed(1, [{ kind: "request", id: "before" }]);
    appendFileSync(join(dir, "diagnostics-1.jsonl"), '{"v":1,"ts":"2026-07-31T12:00:05.000Z","kind":"req\n');
    appendFileSync(
      join(dir, "diagnostics-1.jsonl"),
      JSON.stringify({ v: 1, ts: "2026-07-31T12:00:06.000Z", kind: "request", id: "after" }) + "\n"
    );

    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });
    expect(ids(page)).toEqual(["after", "before"]);
  });

  it("skips a JSON line that is not an object", async () => {
    writeFileSync(join(dir, "diagnostics-1.jsonl"), '"a string"\n[1,2]\nnull\n');
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });
    expect(page.records).toEqual([]);
  });

  it("answers an empty page for a directory that does not exist", async () => {
    const page = await createDiagnosticLogReader({ dir: join(dir, "nope") }).read({ limit: 10 });
    expect(page).toEqual({ records: [], nextCursor: null, truncated: false });
  });

  it("ignores files that are not part of the ring", async () => {
    writeFileSync(join(dir, "notes.txt"), "not a log\n");
    writeFileSync(join(dir, "diagnostics-x.jsonl"), '{"kind":"request","id":"x"}\n');
    seed(1, [{ kind: "request", id: "real" }]);

    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });
    expect(ids(page)).toEqual(["real"]);
  });

  it("rejects a malformed cursor with the typed error, so the route can answer 400", async () => {
    seed(1, [{ kind: "request", id: "a" }]);
    await expect(
      createDiagnosticLogReader({ dir }).read({ limit: 10, cursor: "not-a-cursor" })
    ).rejects.toBeInstanceOf(InvalidDiagnosticCursorError);
  });

  it("rejects a malformed cursor even before the ring exists", async () => {
    await expect(
      createDiagnosticLogReader({ dir: join(dir, "nope") }).read({ limit: 10, cursor: "not-a-cursor" })
    ).rejects.toBeInstanceOf(InvalidDiagnosticCursorError);
  });
});

describe("createDiagnosticLogReader — rotation race", () => {
  it("answers from the oldest retained data with truncated:true when the cursor's file is gone", async () => {
    seed(1, [{ kind: "request", id: "a0" }, { kind: "request", id: "a1" }]);
    seed(2, [{ kind: "request", id: "b0" }, { kind: "request", id: "b1" }]);
    const reader = createDiagnosticLogReader({ dir });

    // Page one ends inside file 1 …
    const first = await reader.read({ limit: 3 });
    expect(ids(first)).toEqual(["b1", "b0", "a1"]);
    expect(first.nextCursor).not.toBeNull();
    expect(first.truncated).toBe(false);

    // … and then the writer rotates file 1 out from under the cursor.
    unlinkSync(join(dir, "diagnostics-1.jsonl"));
    seed(3, [{ kind: "request", id: "c0" }]);

    const second = await reader.read({ limit: 10, cursor: first.nextCursor as string });
    expect(second.truncated).toBe(true);
    // The oldest data STILL retained — never an error, and never a claim that
    // the vanished records were returned.
    expect(ids(second)).toEqual(["b1", "b0"]);
  });

  it("reports truncated when the whole ring is gone, rather than erroring", async () => {
    seed(1, [{ kind: "request", id: "a" }, { kind: "request", id: "b" }]);
    const reader = createDiagnosticLogReader({ dir });
    const first = await reader.read({ limit: 1 });

    unlinkSync(join(dir, "diagnostics-1.jsonl"));

    const second = await reader.read({ limit: 10, cursor: first.nextCursor as string });
    expect(second).toEqual({ records: [], nextCursor: null, truncated: true });
  });

  it("does not report truncated on a FIRST page against an already-rotated ring", async () => {
    // Nothing was promised to this caller, so nothing was withheld.
    seed(4, [{ kind: "request", id: "only" }]);
    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });
    expect(page.truncated).toBe(false);
    expect(ids(page)).toEqual(["only"]);
  });

  it("tolerates the active file growing between pages", async () => {
    seed(1, [{ kind: "request", id: "a0" }, { kind: "request", id: "a1" }]);
    const reader = createDiagnosticLogReader({ dir });
    const first = await reader.read({ limit: 1 });
    expect(ids(first)).toEqual(["a1"]);

    appendFileSync(
      join(dir, "diagnostics-1.jsonl"),
      JSON.stringify({ v: 1, ts: "2026-07-31T13:00:00.000Z", kind: "request", id: "a2" }) + "\n"
    );

    // The cursor names a LINE, so a newly appended record cannot shift the
    // caller's place or make them re-read one.
    const second = await reader.read({ limit: 10, cursor: first.nextCursor as string });
    expect(ids(second)).toEqual(["a0"]);
    expect(second.truncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Error honesty (OBS review fix).
//
// The read path deliberately does NOT inherit the sink's never-fail
// discipline. A failing SINK must not fail a request — nothing depends on the
// sink. A failing READER has exactly one caller, and the answer it used to give
// under any I/O failure was `{records: [], truncated: false}` — the same bytes
// a healthy, quiet daemon returns. That is the one lie a diagnostics surface
// cannot afford.
// ---------------------------------------------------------------------------

describe("createDiagnosticLogReader — error honesty", () => {
  it("an ABSENT log directory is still an empty ring, not a fault", async () => {
    // The fresh-daemon case: the sink creates the dir on first append, so
    // ENOENT here genuinely means nothing has been logged.
    const page = await createDiagnosticLogReader({ dir: join(dir, "never-created") }).read({
      limit: 10,
    });
    expect(page).toEqual({ records: [], nextCursor: null, truncated: false });
  });

  it("throws a typed error when the directory cannot be read for any OTHER reason", async () => {
    // ENOTDIR, produced by pointing the reader at a FILE. A real error from
    // the real syscall — no module mocking, which ESM does not allow here.
    const notADir = join(dir, "definitely-a-file");
    writeFileSync(notADir, "hello");
    await expect(
      createDiagnosticLogReader({ dir: notADir }).read({ limit: 10 })
    ).rejects.toBeInstanceOf(DiagnosticLogUnreadableError);
  });

  it("throws when a FILE cannot be read for a reason other than the rotation race", async () => {
    // EISDIR: a ring entry that is a directory. Stands in for the EACCES /
    // EMFILE / ENOSPC family — anything that is not "the writer pruned it".
    mkdirSync(join(dir, "diagnostics-1.jsonl"));
    await expect(createDiagnosticLogReader({ dir }).read({ limit: 10 })).rejects.toBeInstanceOf(
      DiagnosticLogUnreadableError
    );
  });

  it("reports a file that vanishes MID-WALK as truncated, not as empty", async () => {
    // The rotation race: readdir listed the file, the writer pruned it before
    // the read reached it. Reproduced with a DANGLING SYMLINK, which readdir
    // lists and readFile answers ENOENT for — the same pair of observations.
    // Its records are lost, and a page that reads as empty-and-complete would
    // hide the hole.
    seed(2, [{ kind: "request", id: "new" }]);
    symlinkSync(join(dir, "gone.jsonl"), join(dir, "diagnostics-1.jsonl"));

    const page = await createDiagnosticLogReader({ dir }).read({ limit: 10 });
    expect(ids(page)).toEqual(["new"]);
    expect(page.truncated).toBe(true);
  });
});

describe("createDiagnosticLogReader — filter and cursor validation", () => {
  it("rejects a cursor with a NEGATIVE line component", async () => {
    // Non-negative by construction — encodeCursor only ever sees a loop index
    // that already passed `line >= 0`. A negative one is fabricated, and the
    // walk's descending loop would skip the whole file in silence.
    seed(1, [{ kind: "request", id: "a" }, { kind: "request", id: "b" }]);
    const cursor = Buffer.from("1:-1", "utf8").toString("base64url");
    await expect(
      createDiagnosticLogReader({ dir }).read({ limit: 10, cursor })
    ).rejects.toBeInstanceOf(InvalidDiagnosticCursorError);
  });

  it("rejects an unparseable `since` rather than filtering everything away", async () => {
    seed(1, [{ kind: "request", id: "a" }]);
    for (const since of ["yesterday", "", "nope"]) {
      await expect(
        createDiagnosticLogReader({ dir }).read({ limit: 10, since })
      ).rejects.toBeInstanceOf(InvalidDiagnosticFilterError);
    }
  });

  it("normalizes an offset-bearing `since` before comparing it against `ts`", async () => {
    // Records at 12:00:00Z and 12:00:01Z. "14:00:00+02:00" IS 12:00:00Z, so
    // only the later record survives — but compared as raw TEXT it sorts above
    // both and the page comes back empty.
    seed(1, [{ kind: "request", id: "a" }, { kind: "request", id: "b" }]);
    const page = await createDiagnosticLogReader({ dir }).read({
      limit: 10,
      since: "2026-07-31T14:00:00+02:00",
    });
    expect(ids(page)).toEqual(["b"]);
  });
});
