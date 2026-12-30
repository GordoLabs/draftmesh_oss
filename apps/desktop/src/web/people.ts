// Who may use a Deployer server. The accounts, sessions and invitations are DraftMesh's own, with its
// roles read differently: an owner is an owner, an editor deploys, and a commenter waits to be let in.
import { createInstanceAdmin, isInstanceAdminError } from "@draftmesh/daemon/oss/instance-admin";
import { MetaConflictError, type InviteRole, type MemberRecord, type MetaStore } from "@draftmesh/platform/meta/meta-store";
import type { AuthProduct } from "@draftmesh/server/auth/provider";
import { wordmark } from "../shared/brand";
import type { FieldErrors, Result } from "../shared/contract";
import type { Access, Grant, Me, People as PeopleView } from "../shared/server-contract";
import type { Auth } from "./config";

const roles: Record<InviteRole, string> = {
  editor: "an administrator (can deploy, update and delete servers)",
  commenter: "someone who waits for an owner to let them in",
};
export const PRODUCT: AuthProduct = {
  name: "GordoLabs Deployer",
  roles,
  look: {
    logo: wordmark("light"),
    style: "body{background:#f7f7f6;color:#080808}main>svg{display:block;margin:0 0 1.5rem}button{color:#080808;background:#ff6000}a{color:#080808}",
  },
};

const ROLE = { owner: "owner", admin: "editor" } as const;

export const accessOf = ({ role, disabledAt }: Pick<MemberRecord, "role" | "disabledAt">): Access =>
  disabledAt !== null ? "off" : role === "owner" ? "owner" : role === "editor" ? "admin" : "waiting";

export const mayDeploy = (member: MemberRecord): boolean => ["owner", "admin"].includes(accessOf(member));

export const meOf = (member: MemberRecord): Me => ({ id: member.id, name: member.displayName, email: member.email, access: accessOf(member) });

export interface People {
  view(): Promise<PeopleView>;
  invite(email: string, by: string): Promise<Result<{ link: string }>>;
  cancelInvite(id: string): Promise<Result<null>>;
  setAccess(id: string, grant: Grant): Promise<Result<null>>;
  /** Signs a person out everywhere. */
  revoke(id: string, at: number): Promise<void>;
}

const refused = (title: string, hint: string, fields?: FieldErrors): Result<never> => ({ ok: false, error: { title, hint }, ...(fields ? { fields } : {}) });
const done: Result<null> = { ok: true, value: null };

export function createPeople(opts: {
  meta: MetaStore;
  auth: Auth["kind"];
  publicOrigin(): string;
  /** Their sessions have ended. */
  onRevoked(memberId: string): void;
  now(): number;
}): People {
  const { meta, now } = opts;
  const admin = createInstanceAdmin({ meta, publicOrigin: opts.publicOrigin, providerKind: opts.auth, now, onMemberSessionsRevoked: opts.onRevoked });
  const revoke = async (id: string, at: number): Promise<void> => void (await admin.revokeMemberCredentials(id, at));
  return {
    revoke,

    async view() {
      const [members, invites] = await Promise.all([meta.members.list(), meta.invites.list()]);
      return {
        people: members.map(meOf),
        invites: invites
          .filter((i) => i.acceptedAt === null && i.revokedAt === null && i.expiresAt > now())
          .map((i) => ({ id: i.id, email: i.email ?? "", expiresAt: new Date(i.expiresAt).toISOString() })),
      };
    },

    async invite(email, by) {
      const address = email.trim();
      // Without an address, whoever has the link could use it.
      if (address === "") return refused("Nobody was invited.", "Enter an email address.", { email: "Enter an email address." });
      if (await meta.members.getByEmail(address)) {
        return refused("This person already has an account here.", "Change what they may do in the list instead.");
      }
      try {
        const { url } = await admin.createInvite({ email: address, role: "editor", createdBy: by });
        return { ok: true, value: { link: url } };
      } catch (error) {
        if (!isInstanceAdminError(error)) throw error;
        return refused("Nobody was invited.", error.message, { email: error.message });
      }
    },

    async cancelInvite(id) {
      return (await meta.invites.revoke(id, now())) ? done : refused("The invitation is not open any more.", "It was used or canceled meanwhile.");
    },

    async setAccess(id, grant) {
      try {
        const at = now();
        const member = await meta.members.update(id, grant === "off" ? { disabledAt: at } : { role: ROLE[grant], disabledAt: null });
        if (!member) return refused("This person is no longer in the list.", "Reload the page.");
        if (grant === "off") await revoke(id, at);
        return done;
      } catch (error) {
        if (error instanceof MetaConflictError && error.reason === "last_owner") {
          return refused("This is the only owner.", "Make someone else an owner first.");
        }
        throw error;
      }
    },
  };
}
