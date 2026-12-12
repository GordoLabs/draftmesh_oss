// Issue #1709 (specs/account-deletion-design.md section 5.5): the numbers and
// the closed vocabularies of account deletion, in one place. Constants only:
// nothing here reads, writes or deletes anything.
//
// PHASE 1 IS OPERATOR-RUN, AND IT IS THE DEFAULT. The only request the
// deletion service may create is one a host operator made, for a target the
// operator named, with scope `workspace` or `tenant` (OPERATOR_DELETION_SCOPES,
// OPERATOR_DELETION_SOURCE). The other two sources (a customer's own request,
// the lapse clock) are written by their own files behind their own switches,
// and run only on a host whose composition lists them
// (`runnableDeletionSources`); with the switches unset the list is
// `operator` alone.
//
// The audit log's 90 days is NOT here, on purpose: it is in the database
// (migration 0114, `audit_event_block_mutations`), where the service cannot
// shorten it.

/** Terms section 11: a deletion is finished within this many days of the request. */
export const DELETION_DEADLINE_DAYS = 30;

/** Spec D9, phase 2: how long a self-serve account or organization request can still be cancelled. */
export const ACCOUNT_COOL_OFF_DAYS = 21;

/** Spec D9, phase 2: the same for one workspace. */
export const WORKSPACE_COOL_OFF_DAYS = 7;

/** Terms section 12, phase 3: content of a lapsed account is kept this long after the end of grace. */
export const LAPSE_RETENTION_DAYS = 90;

/** Spec D14, phase 3: days before the date on which a warning goes out, after the notice at the lapse itself. */
export const LAPSE_WARNING_DAYS: readonly number[] = [30, 7, 1];

/** Spec D14, phase 3: the first warning must be at least this old before anything is deleted. */
export const LAPSE_MIN_NOTICE_DAYS = 30;

/**
 * Phase 3: the last warning (one day before the date) must have been accepted
 * for delivery at least this long before anything is deleted. Less than the
 * day it names, so a warning sent an hour late does not push the date; far
 * more than zero, so "warned" never means "a moment ago".
 */
export const LAPSE_FINAL_WARNING_MIN_HOURS = 20;

/** Phase 3: the four warnings of a lapse request, in the order they go out. `warnings.<stage>` on the row is when each was accepted for delivery. */
export const LAPSE_WARNING_STAGES = ["lapsed", "d30", "d7", "d1"] as const;
export type LapseWarningStage = (typeof LAPSE_WARNING_STAGES)[number];

/**
 * Phase 3: how late a dated warning may go out and still be the warning its
 * name says. Later than this, the date moves first (a `d7` or `d1` is never
 * skipped). The rest of the last day after `LAPSE_FINAL_WARNING_MIN_HOURS`.
 */
export const LAPSE_WARNING_SLACK_HOURS = 24 - LAPSE_FINAL_WARNING_MIN_HOURS;

/**
 * Phase 3: THE KINDS OF ACCOUNT THE LAPSE CLOCK EVER SCHEDULES. An
 * organization only. A personal account is never scheduled: by the decision
 * recorded on #1528 a personal paid lapse falls to Free and keeps its
 * content, and the entitlement classifier now says so itself (a personal
 * account is never `lapsed_expired`). This list stays as the second lock, so
 * a later change to the classifier cannot put a personal account on the
 * clock by itself. Widening it is one constant and a decision of its own.
 */
export const LAPSE_CLOCK_KINDS: readonly string[] = Object.freeze(["organization"]);

/** Phase 3: a `report` pass logs at most this many account ids. */
export const LAPSE_REPORT_MAX_ACCOUNTS = 50;

/** `cancel_reason` of a lapse request that ended because the account is no longer lapsed. */
export const LAPSE_CANCEL_RESUBSCRIBED = "resubscribed";

/**
 * `cancel_reason` of a pending workspace request whose workspace a content
 * deletion removed (`./content-eraser.ts`): closed in the step that removed
 * it, never before. Its audit row names the covering request.
 */
export const CANCEL_COVERED = "covered";

/**
 * Phase 3: the hold reason of a content deletion whose account stopped being
 * lapsed AFTER the job had removed a workspace. Fixed words: the operator
 * sees them on the Deletions page.
 */
export const RESUBSCRIBED_MID_JOB_HOLD_REASON =
  "resubscribed_mid_job: the account stopped being lapsed while its content deletion was running. " +
  "The workspaces already removed are not coming back and nothing more is deleted. Tell the account's admins, then cancel this request: " +
  "the stored files of the removed workspaces stay in the bucket, named by no row, until a later deletion of the account covers them.";

/**
 * Phase 3: the hold reason of a lapse request one of whose warnings reached
 * nobody (`./lapse-notices.ts`, `undeliverable`): every copy of it that the
 * mail provider accepted came back as a bounce, or no accepted copy of it is
 * on record at all. Placed by the job's first step, before anything is
 * removed. Fixed words: the operator sees them on the Deletions page.
 */
export const WARNING_UNDELIVERABLE_HOLD_REASON =
  "warning_undeliverable: a warning of this content deletion reached nobody (every address it was sent to refused it, or no accepted copy of it is on record). " +
  "Nothing was deleted. A person must look before anything is: reach the organization's admins another way, then release it once they have been told (the job then runs and is not held for these bounces again), " +
  "or cancel it to keep the content for this lapse (a later lapse is scheduled as usual).";

/**
 * Phase 3: the stages whose warning is never skipped, with how far ahead of
 * the date each must still be when its mail is handed to the provider. A copy
 * that would go out closer than that is not sent: the lapse clock moves the
 * date first (`./lapse-clock.ts`, `dueStage`), and the copy goes then. Each is
 * the stage's lead less `LAPSE_WARNING_SLACK_HOURS`, the same slack the clock
 * allows before it moves the date.
 */
export const LAPSE_WARNING_MIN_LEAD_HOURS: Readonly<Record<"d7" | "d1", number>> = Object.freeze({
  d7: 7 * 24 - LAPSE_WARNING_SLACK_HOURS,
  d1: 24 - LAPSE_WARNING_SLACK_HOURS,
});

/** Spec 5.13, phase 2: the reminder goes out this many days before a self-serve account or organization deletion may start. */
export const DELETION_REMINDER_LEAD_DAYS = 3;

/** Spec 5.13, phase 2: at most this many of an organization's admins are sent a notice of one request (beside the requester and the billing owner). */
export const DELETION_NOTICE_MAX_ADMINS = 20;

/** Phase 4: a deletion notice's outbox row is kept this long after it is sent, then removed. */
export const NOTICE_ROW_RETENTION_DAYS = 30;

/**
 * Phase 4: how long the erasure journal entry of a deletion is kept in the
 * bucket (`erasures/<tenant>/<erasure>.json`; the spec's "receipt"). Longer
 * than the 91 days of backups that could bring the deleted data back.
 */
export const RECEIPT_RETENTION_DAYS = 120;

// ---------------------------------------------------------------------------
// What phase 1 may create
// ---------------------------------------------------------------------------

/** The one source phase 1 writes to `deletion_request.source`. */
export const OPERATOR_DELETION_SOURCE = "operator" as const;

/**
 * The scopes an operator request may have in phase 1. `content` (every
 * workspace and the data keys of a lapsed account, the account itself kept)
 * is the lapse path of phase 3 and is refused until then.
 */
export const OPERATOR_DELETION_SCOPES = ["workspace", "tenant"] as const;
export type OperatorDeletionScope = (typeof OPERATOR_DELETION_SCOPES)[number];

// ---------------------------------------------------------------------------
// Phases 2 and 3: the other two sources, and the switches that let them run
// ---------------------------------------------------------------------------

/** Every value `deletion_request.source` admits (migration 0114). */
export type DeletionSource = "operator" | "self_serve" | "lapse";

/** Phase 2: the source of a request a customer made in a signed-in browser session (`./self-serve-service.ts`). */
export const SELF_SERVE_DELETION_SOURCE = "self_serve" as const;

/** Phase 3: the source of a request the lapse clock made. Always scope `content` (the database refuses another). */
export const LAPSE_DELETION_SOURCE = "lapse" as const;

/** `DRAFTMESH_ACCOUNT_DELETION` (spec D16): who may create a deletion request. Default `operator`. */
export type AccountDeletionMode = "operator" | "self-serve";

/** `DRAFTMESH_LAPSE_RETENTION` (spec D15). Default `off`. `report` counts and logs and writes nothing. */
export type LapseRetentionMode = "off" | "report" | "on";

/** The sources a host runs when nothing was said: an operator's requests, and no other. */
export const OPERATOR_ONLY_SOURCES: readonly DeletionSource[] = Object.freeze([OPERATOR_DELETION_SOURCE]);

/**
 * THE SOURCES WHOSE REQUESTS THIS HOST RUNS, computed ONCE by the composition
 * from the two switches and handed, as the same list, to every piece of code
 * that finds, confirms, authorizes or advances deletion work: the worker's
 * queries, the warrant check, the erasure gate (and so the object sweeper),
 * and the two erasers.
 *
 *   operator     always
 *   self_serve   only when `accountDeletion` is exactly `self-serve`
 *   lapse        only when `lapseRetention` is exactly `on` (never in `report`)
 *
 * A request whose source is not in the list is not promoted, not claimed, not
 * confirmed, not authorized by an eraser and never licenses an object delete,
 * whatever its row says and however it came to exist. Turning a switch off
 * therefore strands that source's requests where they are, running ones
 * included: nothing claims them and their object deletes stop. An operator can
 * still hold, release or cancel them on the Deletions page.
 *
 * Anything but the exact values is the default. There is no input that yields
 * a list without `operator`, and none that yields a source this build does not
 * know.
 */
export function runnableDeletionSources(switches: {
  accountDeletion?: AccountDeletionMode | null;
  lapseRetention?: LapseRetentionMode | null;
}): readonly DeletionSource[] {
  const out: DeletionSource[] = [OPERATOR_DELETION_SOURCE];
  if (switches?.accountDeletion === "self-serve") out.push(SELF_SERVE_DELETION_SOURCE);
  if (switches?.lapseRetention === "on") out.push(LAPSE_DELETION_SOURCE);
  return Object.freeze(out);
}

const KNOWN_SOURCES: readonly string[] = [OPERATOR_DELETION_SOURCE, SELF_SERVE_DELETION_SOURCE, LAPSE_DELETION_SOURCE];

/**
 * A caller's list of runnable sources, made safe to put in a query: only
 * sources this build knows, `operator` always among them, and
 * `OPERATOR_ONLY_SOURCES` when the caller passed nothing. A value that is not
 * a known source THROWS: a list nobody can vouch for runs nothing.
 */
export function normalizeRunnableSources(sources: readonly string[] | undefined | null): readonly DeletionSource[] {
  if (sources === undefined || sources === null) return OPERATOR_ONLY_SOURCES;
  const out = new Set<DeletionSource>([OPERATOR_DELETION_SOURCE]);
  for (const source of sources) {
    if (typeof source !== "string" || !KNOWN_SOURCES.includes(source)) {
      throw new Error("deletion policy: the list of runnable sources names a source this build does not know; nothing is run");
    }
    out.add(source as DeletionSource);
  }
  return Object.freeze([...out]);
}

/**
 * The sources whose request may delete a whole ACCOUNT (scope `tenant`): an
 * operator's and, with its switch, a customer's own. NEVER `lapse`: a lapsed
 * subscription removes content and leaves the account (spec D1).
 */
export function accountDeletionSources(sources: readonly DeletionSource[]): readonly DeletionSource[] {
  return Object.freeze(sources.filter((source) => source !== LAPSE_DELETION_SOURCE));
}

// ---------------------------------------------------------------------------
// The worker (spec 5.5)
// ---------------------------------------------------------------------------

/** A claimed job is another replica's to resume once this lease has run out. */
export const DELETION_LEASE_MS = 5 * 60 * 1000;

/** A failed step is retried after `min(2^attempts minutes, this)`. */
export const DELETION_BACKOFF_CEILING_MS = 6 * 60 * 60 * 1000;

/** Backoff before attempt `attempts + 1` of a failed step. */
export function deletionBackoffMs(attempts: number): number {
  const exponent = Math.min(Math.max(Math.trunc(attempts), 0), 30);
  return Math.min(2 ** exponent * 60 * 1000, DELETION_BACKOFF_CEILING_MS);
}

/** The `records` step deletes at most this many rows of one table per transaction. */
export const DELETION_RECORDS_BATCH_ROWS = 5000;

/** A request not complete this many days before `due_at` is at risk (`deletion.deadline_at_risk`). */
export const DELETION_DEADLINE_AT_RISK_DAYS = 5;

/** The `billing` step waits at most this long for Stripe's end event to be applied before it goes on. */
export const DELETION_BILLING_WAIT_MS = 24 * 60 * 60 * 1000;

/** How often an instance's worker looks for a job an operator created. An idle look is one indexed read. */
export const DELETION_WORKER_TICK_MS = 15 * 1000;

/**
 * How long one claim of a job keeps running steps before it hands the job
 * back (claim released, due at once), so one long deletion never holds a
 * worker's whole attention and a stop is honoured within this.
 */
export const DELETION_WORKER_RUN_BUDGET_MS = 60 * 1000;

/** The longest note or hold reason an operator may record. Plain text about how the request arrived; never content. */
export const DELETION_NOTE_MAX_CHARS = 2000;

/**
 * Spec 5.9: the off-region backups keep 30 daily and 13 weekly snapshots, so
 * deleted data leaves them within this many days. The recorded check states
 * the date; it does not shorten it.
 */
export const BACKUP_RETENTION_DAYS = 91;

// ---------------------------------------------------------------------------
// Closed vocabularies
// ---------------------------------------------------------------------------

/**
 * The six `email_delivery.kind` values migration 0114 admits for deletion
 * notices. An operator's request queues none of them. The four of a
 * self-serve request are queued only on a host with the self-serve deletion
 * switch on (`./deletion-notices.ts`); the lapse clock's two only on a host
 * whose lapse clock is `on` (`./lapse-notices.ts`).
 * An account deletion removes every outbox row of the account EXCEPT rows of
 * these kinds, which are the record that the notice went out and expire on
 * NOTICE_ROW_RETENTION_DAYS.
 */
export const DELETION_NOTICE_KINDS = [
  "deletion_requested",
  "deletion_reminder",
  "deletion_cancelled",
  "deletion_completed",
  "content_deletion_warning",
  "content_deleted",
] as const;
export type DeletionNoticeKind = (typeof DELETION_NOTICE_KINDS)[number];

/** The four of them a SELF-SERVE request sends (phase 2). The other two are the lapse clock's (phase 3). */
export const SELF_SERVE_DELETION_NOTICE_KINDS = [
  "deletion_requested",
  "deletion_reminder",
  "deletion_cancelled",
  "deletion_completed",
] as const satisfies readonly DeletionNoticeKind[];
export type SelfServeDeletionNoticeKind = (typeof SELF_SERVE_DELETION_NOTICE_KINDS)[number];

/**
 * The two of them the LAPSE CLOCK's request sends (phase 3): the warnings
 * before a lapsed organization's content is deleted, and the notice that it
 * was. Queued only on a host whose lapse clock is exactly `on`
 * (`./lapse-notices.ts`).
 */
export const LAPSE_NOTICE_KINDS = ["content_deletion_warning", "content_deleted"] as const satisfies readonly DeletionNoticeKind[];
export type LapseNoticeKind = (typeof LAPSE_NOTICE_KINDS)[number];

/** What a tombstoned tenant row is called (spec D6). It identifies nobody. */
export const DELETED_ACCOUNT_NAME = "Deleted account";
export const DELETED_ORGANIZATION_NAME = "Deleted organization";

/** What an anonymised principal row is called, by its type (spec D6). */
export const DELETED_USER_DISPLAY = "Deleted user";
export const DELETED_AGENT_DISPLAY = "Deleted agent";
export const DELETED_SERVICE_ACCOUNT_DISPLAY = "Deleted service account";

/** The actor name on an audit row and an erasure ledger row written by an operator-run job. Never a person's name. */
export const DELETION_ACTOR_DISPLAY = "DraftMesh";
