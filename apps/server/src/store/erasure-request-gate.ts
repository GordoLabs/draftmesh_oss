// ---------------------------------------------------------------------------
// Issue #1709 (specs/account-deletion-design.md D26, invariant I8; DPA 9.2):
// A HOLD OR A CANCEL STOPS THE DESTRUCTION OF BYTES.
//
// An erasure of a whole workspace or of an account (`erasure.scope` 'workspace'
// or 'tenant') exists only because a deletion request an operator created ran
// its step A (`../deletion/workspace-eraser.ts`, `../deletion/tenant-eraser.ts`;
// `erasure.request_id` is that request's id). Step A is one transaction; what
// follows it (the journal entry, the object deletes, completion) runs later,
// in small pieces, and from more than one place: the deletion job's own drain
// steps, and the #1708 erasure sweeper (`ErasureEngine.resume`, a timer on the
// host), which finishes any erasure a crash left open.
//
// The request can be put on hold, or cancelled, between those pieces. A hold
// is a person's decision that something must be kept (a preservation order);
// a cancelled request never runs again. The erasers read the request locked
// and refuse; this file is the same rule for everything AFTER step A, which
// the erasers do not drive alone. Without it the sweeper would finish the
// erasure of a held request within a minute or two and delete its objects.
//
// THE RULE. A workspace or account erasure ADVANCES (its journal entry is
// written, an object it queued is deleted, it is marked complete) only while
// BOTH hold, read from the database at that moment, on whichever instance:
//
//   1. a deletion request that COVERS its target is RUNNING: the request it
//      ran for, or another for the same workspace, or one for the whole
//      account (an account's job finishes every erasure of the account, also
//      one a workspace request left when the account's job cancelled it). A
//      request of a SOURCE THIS HOST RUNS only: the caller passes the
//      composition's list (`../deletion/policy.ts`,
//      `runnableDeletionSources`), and without one it is an operator's
//      request alone. A running request of any other source (a customer's
//      own while self-serve deletion is switched off, the lapse clock's
//      while it is not `on`) licenses no object delete;
//   2. NO request that covers its target is ON HOLD.
//
// "Running" is the one status in which a job may act: not pending, not
// failed and waiting out its backoff (the job advances its erasures itself
// when it is claimed again), not held, cancelled or completed. An erasure
// whose request row cannot be found does not advance. There is no default
// that lets one through, and nothing here picks or creates a request.
//
// A DOCUMENT PURGE (`scope = 'document'`, #1708) IS NOT TOUCHED BY THIS. It is
// the account's own act on one deleted file and no deletion request owns it:
// it advances as before, AND IT IS NEVER MADE TO WAIT FOR A STOPPED ERASURE.
// When a purge (or any erasure that may advance) queued an address that a
// stopped erasure queued too, the drain (`./blob-erasure.ts`):
//   - deletes NOTHING at that address, whoever asks: the bytes stand for the
//     stopped erasure, as the hold wants;
//   - leaves the stopped erasure's own queue row exactly where it is, so the
//     address stays queued (the commit guard still sees it) and the stopped
//     erasure deletes the object itself when it is let go on, unless a
//     version row names it by then;
//   - settles the OTHER erasure's row for that address as kept, the same
//     outcome as for bytes a version row still names. That erasure has
//     nothing left to do about the address and completes.
// An address a stopped erasure queued used to be settled on nobody's behalf,
// so a customer's purge of the same bytes stayed open, and was reported as a
// sweeper that had fallen behind, for as long as the stop lasted.
//
// WHAT A HOLD OR A CANCEL AFTER STEP A CAN AND CANNOT STOP.
//
//   It CANNOT bring back what step A committed. A workspace's rows (its
//   documents' history, its shares, the workspace itself) are gone from the
//   database the moment `detach` commits; an account's data keys are gone the
//   moment `destroy_keys` commits, and with them every object of the account
//   is unreadable for good, held or not. Neither is undone by anything here.
//
//   It DOES stop every object delete that had not happened yet. For a
//   workspace that was detached while the account lives on, those objects are
//   still sealed under the account's keys, and the nightly database backup
//   still holds the rows that name them until it ages out: together they are
//   what an operator can still produce for a preservation order. After
//   `destroy_keys` the objects that remain are ciphertext nobody can open;
//   they are kept all the same, because the request said stop.
//
//   A HOLD is lifted by a release: the job goes on from its step and finishes
//   the erasure. A CANCEL is final for that request, so the deletion service
//   takes one only while a later request could still finish what it leaves
//   (`../deletion/deletion-service.ts`, CANCEL HAS A LAST MOMENT): never for
//   a workspace request whose `detach` has committed, because no request can
//   name a workspace that is gone; such a request is held, or finished. What
//   IS cancelled past step A is an account's request before its tombstone,
//   and a workspace request the account's own job cancelled when it closed
//   the account: what those had not deleted stays in the bucket, named by no
//   row, until an operator's later request for the same ACCOUNT runs and
//   finishes it (1, above: an account's request covers every erasure of the
//   account).
//
// HOW EXACT IT IS. The object deletes happen in the blob drain, a batch at a
// time, each batch one transaction (`./blob-erasure.ts`). Every batch first
// takes the account's open deletion requests FOR SHARE (`lockOpenRequests`)
// and only then reads which erasures are stopped. A hold or a cancel writes
// the request row, so it either committed before the batch read (and the
// batch leaves that erasure's addresses alone) or it waits for the batch,
// which is a few objects and a second or two. Once a hold or a cancel has
// been answered, no further object is deleted on that request's behalf. (One
// exception, of no practical weight: a request that is created AND put on
// hold while one batch runs is seen by the next batch.) The batch never waits
// for those row locks: it asks NOWAIT, and when a job step or an operator's
// act holds one it gives up that try and comes back, exactly as it does for
// a busy blob lock.
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { normalizeRunnableSources } from "../deletion/policy.js";

type Exec = Pick<NodePgDatabase, "execute">;

/**
 * A request row of alias `r` covers the target of the erasure row of alias `e`
 * (the header, 1). A `content` request (the lapse path) covers every erasure
 * of its account, as an account request does: its job removes every workspace
 * and then the account's keys.
 */
function covers(r: SQL, e: SQL): SQL {
  return sql`(${r}.id = ${e}.request_id OR ${r}.scope IN ('tenant', 'content') OR (${r}.scope = 'workspace' AND ${r}.workspace_id = ${e}.workspace_id))`;
}

/**
 * THE RULE as a predicate over one `erasure` row, whose table alias in the
 * caller's query is `alias`: true when the erasure may advance now. Always
 * true for a document purge. The alias is a constant of the calling code,
 * never input.
 *
 * `sources`: the sources this host runs (the header, 1). Absent: `operator`
 * alone. A held request stops an erasure WHATEVER its source: a hold is never
 * filtered.
 */
export function erasureMayAdvance(alias: string, sources?: readonly string[]): SQL {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new Error("erasure request gate: the alias is not an identifier");
  const e = sql.raw(alias);
  const runnable = sql`${sql.param([...normalizeRunnableSources(sources)])}::text[]`;
  return sql`(${e}.scope = 'document' OR (
        EXISTS (SELECT 1 FROM deletion_request gate_r
                 WHERE gate_r.tenant_id = ${e}.tenant_id AND gate_r.source = ANY(${runnable}) AND gate_r.status = 'running'
                   AND ${covers(sql.raw("gate_r"), e)})
    AND NOT EXISTS (SELECT 1 FROM deletion_request gate_h
                     WHERE gate_h.tenant_id = ${e}.tenant_id AND gate_h.status = 'held'
                       AND ${covers(sql.raw("gate_h"), e)})))`;
}

/** Of `erasureIds`, the ones that may advance now. An id with no ledger row is not among them. */
export async function advanceableErasures(exec: Exec, erasureIds: readonly string[], sources?: readonly string[]): Promise<Set<string>> {
  if (erasureIds.length === 0) return new Set();
  const res = await exec.execute<{ id: string }>(sql`
    SELECT e.id FROM erasure e
     WHERE e.id = ANY(${sql.param([...new Set(erasureIds)])}::text[]) AND ${erasureMayAdvance("e", sources)}`);
  return new Set(res.rows.map((r) => r.id));
}

/**
 * The account's open erasures that may NOT advance now. A drain deletes
 * nothing at an address one of them queued and never touches its queue rows;
 * another erasure's row for such an address it settles as kept (the header,
 * A DOCUMENT PURGE). Empty for an account no deletion request was ever
 * stopped in, which is nearly every account.
 */
export async function stoppedErasures(exec: Exec, tenantId: string, sources?: readonly string[]): Promise<string[]> {
  const res = await exec.execute<{ id: string }>(sql`
    SELECT e.id FROM erasure e
     WHERE e.tenant_id = ${tenantId} AND e.state <> 'complete' AND NOT ${erasureMayAdvance("e", sources)}`);
  return res.rows.map((r) => r.id);
}

/**
 * Take every open deletion request of the account FOR SHARE until `tx` ends,
 * WITHOUT WAITING (the header, "HOW EXACT IT IS"). While they are held no
 * hold, cancel, release, claim or completion of any of them can commit, so
 * what `stoppedErasures` reads next on `tx` stays true to the end of `tx`.
 * REJECTS with Postgres `lock_not_available` (55P03) when another transaction
 * holds one of the rows: `tx` is then aborted, and the caller gives up this
 * try with nothing done. One indexed read of nothing for an account with no
 * open request.
 */
export async function lockOpenRequests(tx: Exec, tenantId: string): Promise<void> {
  await tx.execute(sql`
    SELECT id FROM deletion_request
     WHERE tenant_id = ${tenantId} AND status IN ('pending', 'held', 'running', 'failed')
     ORDER BY id
       FOR SHARE NOWAIT`);
}
