/**
 * Keeps this server's members in step with one organization at the identity provider (WorkOS), so a
 * company's own directory decides who has access: SAML sign-in and SCIM changes both end up as
 * memberships of that organization.
 *
 *  - Active in the organization → a member here, with the join role, before or at first sign-in.
 *  - Turned off or removed there → disabled here, with sessions, personal tokens and agents cut.
 *  - Active again → enabled again, but only when it was this sync that disabled them.
 *
 * It polls rather than taking webhooks: nothing has to reach the server from outside, there is no
 * second secret to set up, and a missed event cannot leave someone with access.
 *
 * What it leaves alone: people who never belonged to the organization (invited guests), anyone an
 * owner disabled or enabled again by hand, roles after joining, and the last owner. Nobody is
 * disabled on the strength of a list alone: each removal is confirmed by asking about that person.
 */
import {
  MetaConflictError,
  type MemberRecord,
  type MetaStore,
} from "@draftmesh/platform/meta/meta-store";
import { validateEmail } from "./builtin-core.js";
import { displayNameFor, foldsOnlyAscii } from "./external-membership.js";
import {
  externalSubjectKey,
  subjectInNamespace,
  UpstreamAuthError,
  type ExternalIdentity,
  type UpstreamDirectory,
} from "./external-types.js";

/** The pause between the end of one sync and the start of the next. */
export const DIRECTORY_SYNC_INTERVAL_MS = 60_000;

export interface DirectorySyncOptions {
  meta: MetaStore;
  directory: UpstreamDirectory;
  subjectNamespace: string;
  /** Cuts every credential of a member who was just disabled: sessions, personal tokens, agents. */
  revokeCredentials(memberId: string, at: number): Promise<unknown>;
  log(line: string): void;
  now?: () => number;
  intervalMs?: number;
}

export interface DirectorySync {
  /**
   * Brings one person in line at sign-in, before the ordinary membership rules run. Answers whether the
   * organization has them. Throws UpstreamAuthError when the IdP cannot say.
   */
  settle(identity: ExternalIdentity): Promise<boolean>;
  /** Makes an active person a member, for a sign-in that no invite answered. */
  admit(identity: ExternalIdentity): Promise<void>;
  /** One full pass. Never throws. */
  sync(): Promise<void>;
  start(): void;
  stop(): void;
}

/**
 * What this sync last did with a member. "active": seen in the organization. "removed": disabled by
 * this sync. Absent: never seen there, or an owner has taken over.
 */
type Mark = "active" | "removed";

export function createDirectorySync(opts: DirectorySyncOptions): DirectorySync {
  const { meta, directory, subjectNamespace, log } = opts;
  const now = opts.now ?? Date.now;
  // Named after the organization: pointing the server at another one must not remove everybody.
  const marks = `directory:${directory.organizationId}`;

  /** One change at a time: a sign-in and a sync must not both decide about the same person. */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  const markOf = async (id: string): Promise<Mark | null> => ((await meta.kv.get(marks, id))?.value as Mark | undefined) ?? null;
  async function setMark(id: string, mark: Mark | null): Promise<void> {
    const held = await meta.kv.get(marks, id);
    if (mark === null) {
      if (held !== null) await meta.kv.delete(marks, id);
    } else if (held?.value !== mark) {
      await meta.kv.put(marks, id, mark, held?.version ?? null);
    }
  }

  const audit = async (action: string, memberId: string): Promise<void> => {
    try {
      await meta.activity.append({ actorId: null, actorKind: "system", action, detail: { memberId }, at: now() });
    } catch {
      log(`directory: could not record activity ${action}`);
    }
  };

  /** The person is active in the organization. */
  async function keep(member: MemberRecord): Promise<void> {
    if (member.disabledAt !== null) {
      // Disabled, but not by this sync: an owner's decision stands.
      if ((await markOf(member.id)) !== "removed") return;
      await meta.members.update(member.id, { disabledAt: null });
      await audit("directory.member_enabled", member.id);
    }
    await setMark(member.id, "active");
  }

  let ownerWarned = false;

  /** The person was turned off in the organization, or is not in it any more. */
  async function drop(member: MemberRecord): Promise<void> {
    const at = now();
    if (member.disabledAt === null) {
      try {
        await meta.members.update(member.id, { disabledAt: at });
      } catch (err) {
        if (!(err instanceof MetaConflictError) || err.reason !== "last_owner") throw err;
        if (!ownerWarned) log("directory: the last owner is not in the organization any more, and keeps access; make someone else an owner.");
        ownerWarned = true;
        return;
      }
      await opts.revokeCredentials(member.id, at);
      await setMark(member.id, "removed");
      await audit("directory.member_disabled", member.id);
      return;
    }
    // Already disabled: by an owner, or by a run that stopped half-way. Finish the cut, and let an
    // owner decide about enabling again.
    await opts.revokeCredentials(member.id, at);
    await setMark(member.id, null);
  }

  /** Whether losing the membership takes this member's access away. `explicit`: listed, but turned off. */
  async function isDroppable(member: MemberRecord, explicit: boolean): Promise<boolean> {
    const mark = await markOf(member.id);
    // "removed" and enabled: an owner let them back in by hand.
    return mark === "active" || (explicit && mark === null && member.disabledAt === null);
  }

  /** Links an existing member by verified address, under the same rules as signing in. */
  async function linkByEmail(identity: ExternalIdentity, email: string): Promise<MemberRecord | "taken" | null> {
    const member = await meta.members.getByEmail(email);
    if (member === null) return null;
    const { externalSubject } = member;
    if (!identity.emailVerified || member.disabledAt !== null) return "taken";
    if (externalSubject !== null && subjectInNamespace(externalSubject, subjectNamespace)) return "taken";
    const linked = await meta.members.linkExternalSubject(member.id, externalSubject, externalSubjectKey(subjectNamespace, identity.subject));
    return linked ?? "taken";
  }

  async function create(identity: ExternalIdentity): Promise<void> {
    const email = validateEmail(identity.email);
    if (email === null || !foldsOnlyAscii(identity.email, email)) return;
    const known = await linkByEmail(identity, email);
    if (known === "taken") return;
    if (known !== null) {
      await setMark(known.id, "active");
      return;
    }
    let member: MemberRecord;
    try {
      member = await meta.members.create({
        email,
        displayName: displayNameFor(identity, email),
        role: directory.joinRole,
        externalSubject: externalSubjectKey(subjectNamespace, identity.subject),
      });
    } catch (err) {
      // A sign-in elsewhere made them first; the next pass finds them.
      if (err instanceof MetaConflictError) return;
      throw err;
    }
    await setMark(member.id, "active");
    await audit("directory.member_added", member.id);
  }

  const bySubject = (subject: string): Promise<MemberRecord | null> =>
    meta.members.getByExternalSubject(externalSubjectKey(subjectNamespace, subject));

  async function pass(): Promise<void> {
    // Before there is an owner, the setup link must still find nobody here.
    if ((await meta.members.countCredentialedOwners()) === 0) return;
    const standings = new Map((await directory.list()).map((s) => [s.subject, s.active]));
    if (standings.size === 0) {
      log("directory: the organization has no members, so nobody was changed; check the organization id.");
      return;
    }
    const strangers = new Set<string>();
    for (const [subject, active] of standings) {
      if (active && (await bySubject(subject)) === null) strangers.add(subject);
    }
    const people = strangers.size > 0 ? await directory.people() : [];

    await exclusive(async () => {
      const prefix = `${subjectNamespace}#`;
      for (const member of await meta.members.list()) {
        if (member.externalSubject === null || !subjectInNamespace(member.externalSubject, subjectNamespace)) continue;
        const subject = member.externalSubject.slice(prefix.length);
        const active = standings.get(subject);
        if (active === true) {
          await keep(member);
        } else if ((await isDroppable(member, active === false)) && !(await directory.isActive(subject))) {
          await drop(member);
        }
      }
      // An invite sets its own role, so someone invited waits for their first sign-in.
      const at = now();
      const invited = new Set(
        (await meta.invites.list())
          .filter((i) => i.email !== null && i.revokedAt === null && i.acceptedAt === null && i.expiresAt > at)
          .map((i) => validateEmail(i.email)),
      );
      for (const person of people) {
        if (!strangers.has(person.subject) || invited.has(validateEmail(person.email))) continue;
        if ((await bySubject(person.subject)) === null) await create(person);
      }
    });
  }

  let failing = false;
  async function sync(): Promise<void> {
    try {
      await pass();
      if (failing) log("directory: reading the organization works again.");
      failing = false;
    } catch (err) {
      // Once per outage, not once a minute.
      if (!failing) {
        log(`directory: could not bring members up to date (${err instanceof UpstreamAuthError ? err.message : err instanceof Error ? err.name : "error"}); will retry.`);
      }
      failing = true;
    }
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loop = async (): Promise<void> => {
    await sync();
    if (stopped) return;
    timer = setTimeout(() => void loop(), opts.intervalMs ?? DIRECTORY_SYNC_INTERVAL_MS);
    timer.unref();
  };

  return {
    async settle(identity) {
      const active = await directory.isActive(identity.subject);
      await exclusive(async () => {
        const member = await bySubject(identity.subject);
        if (member === null) return;
        if (active) await keep(member);
        else if (await isDroppable(member, false)) await drop(member);
      });
      return active;
    },
    admit: (identity) =>
      exclusive(async () => {
        if ((await bySubject(identity.subject)) === null) await create(identity);
      }),
    sync,
    start() {
      void loop();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
