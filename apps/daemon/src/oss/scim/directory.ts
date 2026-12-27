// Keeps members in step with a company's directory, which sends each change over SCIM (http.ts).
//
//  - Added there → a member here, with the join role, ready for their first sign-in. Somebody who
//    already has an account keeps it, and their role.
//  - Turned off or deleted there → disabled here, with sessions, tokens, connected apps and agents cut.
//  - Turned on again → enabled again, but only when it was the directory that disabled them.
//
// What it leaves alone: people the directory never sent, anyone an owner disabled or enabled by hand,
// roles after joining, and the last owner. An account is matched by email address, so whoever holds the
// token decides which address belongs to whom: the same trust sign-in already puts in the provider.
//
// The other direction, polling a WorkOS organization, is apps/server/src/auth/providers/directory-sync.ts.

import {
  MetaConflictError,
  type DirectoryUserRecord,
  type InviteRole,
  type MemberRecord,
  type MetaStore,
} from "@draftmesh/platform/meta/meta-store";
import { constantTimeEqual } from "@draftmesh/server/auth/pkce";
import { validateEmail } from "@draftmesh/server/auth/providers/builtin-core";
import { displayNameFor } from "@draftmesh/server/auth/providers/external-membership";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";
import { emailOf, nameOf, ScimError, type ScimUser, type UserFilter } from "./protocol.js";

export const SCIM_TOKEN_PREFIX = "dm_scim_";
const KV_DIRECTORY = "scim";
const CONNECTION = "connection";
const LAST_USED = "lastUsed";
/** How often the "last used" time is written, at most. */
const LAST_USED_STEP_MS = 60_000;

export interface DirectoryStatus {
  enabled: boolean;
  /** The role people get when the directory adds them. */
  joinRole: InviteRole;
  lastUsedAt: number | null;
  /** How many people the directory has sent and not deleted. */
  people: number;
}

export interface ScimDirectoryOptions {
  meta: MetaStore;
  /** Cuts every credential of a member who was just disabled. */
  revokeCredentials(memberId: string, at: number): Promise<unknown>;
  log(line: string): void;
  now?: () => number;
}

export interface ScimDirectory {
  status(): Promise<DirectoryStatus>;
  /** Turns the sync on, or replaces its token. The token is returned once and only its hash is kept. */
  issueToken(joinRole?: InviteRole): Promise<string>;
  /** False while the sync is off. */
  setJoinRole(role: InviteRole): Promise<boolean>;
  /** Stops accepting the directory's requests. Changes nobody's access. False when it was off already. */
  turnOff(): Promise<boolean>;
  verify(token: string): Promise<boolean>;

  get(id: string): Promise<DirectoryUserRecord>;
  find(filter: UserFilter, offset: number, limit: number): Promise<{ total: number; users: DirectoryUserRecord[] }>;
  create(user: ScimUser): Promise<DirectoryUserRecord>;
  /** Replaces what the directory says about a person with what `change` makes of it. */
  update(id: string, change: (present: ScimUser) => ScimUser): Promise<DirectoryUserRecord>;
  remove(id: string): Promise<void>;
}

interface Connection { tokenHash: string; joinRole: InviteRole }

const notFound = (): ScimError => new ScimError(404, "There is no such user.");
const taken = (what: string): ScimError => new ScimError(409, `Another user already has this ${what}.`, "uniqueness");
const LAST_OWNER = "This person is the last owner of the DraftMesh server and keeps access. Make somebody else an owner first.";

export function createScimDirectory(opts: ScimDirectoryOptions): ScimDirectory {
  const { meta, log } = opts;
  const now = opts.now ?? Date.now;

  /** One change at a time: directories send several at once, and two may be about the same person. */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  async function connection(): Promise<(Connection & { version: number }) | null> {
    const entry = await meta.kv.get(KV_DIRECTORY, CONNECTION);
    return entry === null ? null : { ...(JSON.parse(entry.value) as Connection), version: entry.version };
  }
  async function saveConnection(next: Connection, version: number | null): Promise<void> {
    await meta.kv.put(KV_DIRECTORY, CONNECTION, JSON.stringify(next), version);
  }

  const audit = async (action: string, memberId: string): Promise<void> => {
    try {
      await meta.activity.append({ actorId: null, actorKind: "system", action, detail: { memberId }, at: now() });
    } catch {
      log(`directory: could not record activity ${action}`);
    }
  };

  const memberName = (user: Pick<ScimUser, "profile">, email: string): string =>
    displayNameFor({ subject: "", email, emailVerified: true, displayName: nameOf(user.profile) }, email);

  /** The person may have access. */
  async function letIn(row: DirectoryUserRecord, member: MemberRecord): Promise<void> {
    // Disabled at another moment than the directory's: an owner did that, and it stands.
    if (member.disabledAt === null || member.disabledAt !== row.disabledAt) return;
    await meta.members.update(member.id, { disabledAt: null });
    await audit("directory.member_enabled", member.id);
  }

  /**
   * The person must not have access any more. Noting the moment first makes a run that stopped half-way
   * safe to repeat: the directory tries again, and the second run still knows the cut as its own.
   */
  async function shutOut(row: DirectoryUserRecord, member: MemberRecord): Promise<number | null> {
    let at = row.disabledAt;
    if (member.disabledAt === null) {
      at = now();
      await meta.directoryUsers.update(row.id, { disabledAt: at });
      try {
        await meta.members.update(member.id, { disabledAt: at });
      } catch (err) {
        await meta.directoryUsers.update(row.id, { disabledAt: null });
        if (!(err instanceof MetaConflictError) || err.reason !== "last_owner") throw err;
        log("directory: the last owner was turned off in the directory, and keeps access; make someone else an owner.");
        throw new ScimError(409, LAST_OWNER, "mutability");
      }
      await audit("directory.member_disabled", member.id);
    }
    await opts.revokeCredentials(member.id, now());
    return at;
  }

  /** The newest open invite for this address decides the role of someone who was invited first. */
  async function roleFor(email: string): Promise<{ role: InviteRole; inviteIds: string[] }> {
    const at = now();
    const open = (await meta.invites.list()).filter(
      (i) => i.email !== null && i.revokedAt === null && i.acceptedAt === null && i.expiresAt > at && validateEmail(i.email) === email,
    );
    return { role: open.at(-1)?.role ?? (await connection())?.joinRole ?? "commenter", inviteIds: open.map((i) => i.id) };
  }

  /** The member with this address, taking over the row of a person the directory deleted before. */
  async function claim(email: string, rowId: string | null): Promise<{ member: MemberRecord; disabledAt: number | null } | null> {
    const member = await meta.members.getByEmail(email);
    if (member === null) return null;
    const held = await meta.directoryUsers.getByMember(member.id);
    if (held === null || held.id === rowId) return { member, disabledAt: held?.disabledAt ?? null };
    if (held.deletedAt === null) throw taken("email address");
    await meta.directoryUsers.remove(held.id);
    return { member, disabledAt: held.disabledAt };
  }

  async function join(user: ScimUser, email: string): Promise<MemberRecord> {
    const { role, inviteIds } = await roleFor(email);
    const member = await meta.members.create({ email, displayName: memberName(user, email), role });
    for (const id of inviteIds) await meta.invites.revoke(id, now());
    await audit("directory.member_added", member.id);
    return member;
  }

  const userOf = (row: DirectoryUserRecord): ScimUser => ({
    userName: row.userName, externalId: row.externalId, active: row.active, profile: row.profile,
  });

  async function live(id: string): Promise<DirectoryUserRecord> {
    const row = await meta.directoryUsers.get(id);
    if (row === null || row.deletedAt !== null) throw notFound();
    return row;
  }

  async function assertUserNameFree(userName: string, rowId: string | null): Promise<void> {
    const { users } = await meta.directoryUsers.list({ userName, offset: 0, limit: 1 });
    if (users[0] !== undefined && users[0].id !== rowId) throw taken("userName");
  }

  /** Gives a person who may have access their member, and takes it from one who may not. */
  async function settle(row: DirectoryUserRecord, user: ScimUser): Promise<DirectoryUserRecord> {
    let member = row.memberId === null ? null : await meta.members.get(row.memberId);
    let current = row;
    if (member === null && user.active) {
      const known = await claim(row.email, row.id);
      member = known?.member ?? (await join(user, row.email));
      current = (await meta.directoryUsers.update(row.id, { memberId: member.id, disabledAt: known?.disabledAt ?? null })) ?? row;
    }
    let disabledAt: number | null = null;
    if (member !== null) {
      if (user.active) await letIn(current, member);
      else disabledAt = await shutOut(current, member);
    }
    // `active` is written last, so a change that failed on the way is still a change next time.
    return (await meta.directoryUsers.update(row.id, { active: user.active, disabledAt })) ?? row;
  }

  /** A new address or name follows through to the member, unless DraftMesh has its own by now. */
  async function follow(row: DirectoryUserRecord, user: ScimUser, email: string): Promise<void> {
    const member = row.memberId === null ? null : await meta.members.get(row.memberId);
    if (member === null) return;
    const patch: { email?: string; displayName?: string } = {};
    if (email !== row.email && member.email === row.email) patch.email = email;
    const name = memberName(user, email);
    if (name !== member.displayName && member.displayName === memberName(row, row.email)) patch.displayName = name;
    if (Object.keys(patch).length === 0) return;
    try {
      await meta.members.update(member.id, patch);
    } catch (err) {
      if (err instanceof MetaConflictError && err.reason === "email_taken") throw taken("email address");
      throw err;
    }
  }

  return {
    async status() {
      const held = await connection();
      const lastUsed = await meta.kv.get(KV_DIRECTORY, LAST_USED);
      return {
        enabled: held !== null,
        joinRole: held?.joinRole ?? "commenter",
        lastUsedAt: held === null || lastUsed === null ? null : Number(lastUsed.value),
        people: (await meta.directoryUsers.list({ offset: 0, limit: 0 })).total,
      };
    },

    issueToken: (joinRole) =>
      exclusive(async () => {
        const held = await connection();
        const token = SCIM_TOKEN_PREFIX + mintSessionToken();
        await saveConnection({ tokenHash: hashSessionToken(token), joinRole: joinRole ?? held?.joinRole ?? "commenter" }, held?.version ?? null);
        await meta.kv.delete(KV_DIRECTORY, LAST_USED);
        return token;
      }),

    setJoinRole: (joinRole) =>
      exclusive(async () => {
        const held = await connection();
        if (held === null) return false;
        await saveConnection({ tokenHash: held.tokenHash, joinRole }, held.version);
        return true;
      }),

    turnOff: () => exclusive(() => meta.kv.delete(KV_DIRECTORY, CONNECTION)),

    async verify(token) {
      const held = await connection();
      if (held === null || !token.startsWith(SCIM_TOKEN_PREFIX) || !constantTimeEqual(hashSessionToken(token), held.tokenHash)) return false;
      const at = now();
      const last = await meta.kv.get(KV_DIRECTORY, LAST_USED);
      if (last === null || at - Number(last.value) >= LAST_USED_STEP_MS) {
        // Two requests at once: either time will do.
        await meta.kv.put(KV_DIRECTORY, LAST_USED, String(at), last?.version ?? null).catch(() => undefined);
      }
      return true;
    },

    get: live,
    find: (filter, offset, limit) => meta.directoryUsers.list({ ...filter, offset, limit }),

    create: (user) =>
      exclusive(async () => {
        const email = emailOf(user);
        await assertUserNameFree(user.userName, null);
        const known = await claim(email, null);
        const row = await meta.directoryUsers.create({
          userName: user.userName, externalId: user.externalId, email, profile: user.profile,
          // What `settle` starts from: whoever has an account here has access until it says otherwise.
          active: known !== null, memberId: known?.member.id ?? null, disabledAt: known?.disabledAt ?? null,
        });
        try {
          return await settle(row, user);
        } catch (err) {
          // The directory will send the person again. As a deleted row, this one still knows then
          // whether the directory was who disabled the member.
          await meta.directoryUsers.update(row.id, { deletedAt: now() });
          throw err;
        }
      }),

    update: (id, change) =>
      exclusive(async () => {
        const row = await live(id);
        const user = change(userOf(row));
        const email = emailOf(user);
        await assertUserNameFree(user.userName, id);
        await follow(row, user, email);
        const saved = await meta.directoryUsers.update(id, {
          userName: user.userName, externalId: user.externalId, email, profile: user.profile,
        });
        if (saved === null) throw notFound();
        // Only a change counts: an owner who let somebody back in by hand is not overruled by a repeat.
        return user.active === row.active ? saved : await settle(saved, user);
      }),

    remove: (id) =>
      exclusive(async () => {
        const row = await live(id);
        const gone = row.active ? await settle(row, { ...userOf(row), active: false }) : row;
        if (gone.memberId === null) await meta.directoryUsers.remove(id);
        else await meta.directoryUsers.update(id, { deletedAt: now() });
      }),
  };
}
